/**
 * ONE shared, pure classifier for ARC broadcast results (DECISIONS.md "Send
 * ledger: a signed payment owns its coins; never rebuild, resend the same tx").
 *
 * Replaces the hand-written ARC readers that used to live in client-boot.ts
 * (twice) and boot-confirm. Every caller that broadcasts a signed payment must
 * act on the OUTCOME, never on `status === "success"` alone:
 *
 *   live           ARC accepted the tx (any status the SDK reports as success:
 *                  SEEN_ON_NETWORK / ACCEPTED_BY_NETWORK / MINED / STORED / …).
 *   already_known  Our exact tx is already in the mempool / chain (code 257,
 *                  "already known", "already in the mempool"). Same txid → it
 *                  IS our payment → treat exactly like live. Never when the
 *                  result is a conflict (258 / "conflict").
 *   held           ARC is holding it as an orphan (parent not yet propagated).
 *                  NOT a failure: the identical tx must be re-sent later. Its
 *                  inputs stay reserved; its change must not be chained on.
 *   conflict       A DIFFERENT tx spent our inputs first (DOUBLE_SPEND_ATTEMPTED,
 *                  258, 466, "conflict"). Carries `competingTxs` so the caller
 *                  can tell "the competitor is our own earlier payment" apart
 *                  from "spent elsewhere".
 *   rejected       Definitive: this tx can never be accepted (MALFORMED,
 *                  INVALID, REJECTED, fee too low 465, other 46x validation,
 *                  other 4xx client errors). Its inputs may be released.
 *   indeterminate  We don't know (thrown network error, timeout, 5xx, 429,
 *                  "missing inputs", anything unrecognised). Treat like held:
 *                  re-send the same bytes, never rebuild, never release early.
 *
 * Precedence (deliberate): held → live → conflict → already_known → missing
 * inputs (indeterminate) → rejected → indeterminate. "held" is checked BEFORE
 * conflict and before success so an orphan is never mistaken for either.
 *
 * Structured-code caution (kept from the old readers): numeric codes are only
 * ever compared by EQUALITY on structured fields (`code`, `more.status`). We
 * never substring-match digits in free text — "257" appears inside txid hex,
 * timestamps and fee amounts, and a previous `desc.includes("257")` classified
 * failed broadcasts as success.
 *
 * Pure + no I/O. Exported for the server (boot-confirm uses it today; the
 * server wallet adopts it in Batch C).
 */

export type BroadcastOutcome =
  | "live"
  | "already_known"
  | "held"
  | "conflict"
  | "rejected"
  | "indeterminate";

export interface ClassifiedBroadcast {
  outcome: BroadcastOutcome;
  /** txids ARC reported as competing for our inputs (conflict only; may be empty). */
  competingTxs: string[];
  /** Structured code as reported (txStatus / HTTP status / node reject code), for logs. */
  code: string;
  /** Human-readable description, for logs only. Never parse digits out of it. */
  description: string;
}

/** ARC txStatus values that are definitive rejections (never acceptable). */
const REJECT_STATUSES = new Set(["MALFORMED", "INVALID", "REJECTED"]);

/** 4xx codes that are NOT definitive about the tx itself (retry with same bytes). */
const NON_DEFINITIVE_4XX = new Set([408, 409, 425, 429]);

function str(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function collectCompeting(...sources: unknown[]): string[] {
  const out = new Set<string>();
  for (const s of sources) {
    if (!Array.isArray(s)) continue;
    for (const t of s) {
      if (typeof t === "string" && /^[0-9a-fA-F]{64}$/.test(t)) out.add(t.toLowerCase());
    }
  }
  return Array.from(out);
}

/** Integer HTTP-style status from a STRUCTURED field only (exact digits, no substrings). */
function structuredStatusNumber(...values: string[]): number | null {
  for (const v of values) {
    const t = v.trim();
    if (/^\d{3}$/.test(t)) return Number(t);
  }
  return null;
}

/**
 * Classify an ARC broadcast result (SDK `BroadcastResponse | BroadcastFailure`),
 * a raw ARC JSON body, or a thrown error.
 */
export function classifyBroadcast(result: unknown): ClassifiedBroadcast {
  const r = asRecord(result);
  // Thrown errors, undefined, strings → we can't know what happened.
  if (!r || result instanceof Error) {
    const description =
      result instanceof Error ? result.message : typeof result === "string" ? result : "";
    return { outcome: "indeterminate", competingTxs: [], code: "", description };
  }

  const more = asRecord(r.more);
  const status = str(r.status).toLowerCase();
  const code = str(r.code).trim();
  const description = str(r.description) || str(r.message) || str(more?.detail);
  const txStatus = (str(r.txStatus) || str(more?.txStatus)).trim().toUpperCase();
  const extraInfo = str(r.extraInfo) || str(more?.extraInfo);
  const moreStatus = str(more?.status).trim();
  const title = str(more?.title);
  const competingTxs = collectCompeting(r.competingTxs, more?.competingTxs);

  const codeU = code.toUpperCase();
  const text = `${description} ${extraInfo} ${title} ${str(r.message)} ${str(more?.detail)}`
    .toLowerCase()
    .trim();
  const base = { competingTxs, code: code || txStatus, description: description || extraInfo };

  // 1. HELD — an orphan anywhere wins over everything (checked before conflict).
  const orphan =
    codeU.includes("ORPHAN") ||
    txStatus.includes("ORPHAN") ||
    text.includes("orphan") ||
    str(r.message).toUpperCase().includes("ORPHAN");
  if (orphan) return { outcome: "held", ...base };

  // 2. LIVE — the SDK only reports success for accepted statuses (it already maps
  //    DOUBLE_SPEND_ATTEMPTED / REJECTED / INVALID / MALFORMED / stale / orphan to error).
  if (status === "success") return { outcome: "live", ...base };

  // 3. CONFLICT — a different tx spent our inputs.
  const conflict =
    code === "258" ||
    code === "466" ||
    moreStatus === "466" ||
    codeU === "DOUBLE_SPEND_ATTEMPTED" ||
    txStatus === "DOUBLE_SPEND_ATTEMPTED" ||
    text.includes("conflict") ||
    text.includes("double spend") ||
    text.includes("double_spend");
  if (conflict) return { outcome: "conflict", ...base };

  // 4. ALREADY KNOWN — our exact bytes are already there (never a conflict: handled above).
  const alreadyKnown =
    code === "257" ||
    /\balready[- _]known\b/.test(text) ||
    text.includes("already in the mempool") ||
    /\balready (mined|in (the )?block)\b/.test(text) ||
    txStatus === "MINED" ||
    txStatus === "SEEN_ON_NETWORK" ||
    txStatus === "ACCEPTED_BY_NETWORK";
  if (alreadyKnown) return { outcome: "already_known", ...base };

  // 5. "Missing inputs" is ambiguous (unknown parent OR spent in a block) —
  //    never a definitive conflict/rejection. Re-send the same bytes later.
  if (text.includes("missing inputs") || text.includes("missingorspent")) {
    return { outcome: "indeterminate", ...base };
  }

  // 6. REJECTED — definitive validation failures.
  if (REJECT_STATUSES.has(codeU) || REJECT_STATUSES.has(txStatus)) {
    return { outcome: "rejected", ...base };
  }
  const httpish = structuredStatusNumber(code, moreStatus);
  if (httpish !== null) {
    if (httpish >= 400 && httpish < 500 && !NON_DEFINITIVE_4XX.has(httpish)) {
      return { outcome: "rejected", ...base };
    }
  }

  // 7. Everything else (5xx, timeouts, 429, MINED_IN_STALE_BLOCK, unknown) → indeterminate.
  return { outcome: "indeterminate", ...base };
}

/** live or already_known — the network has our exact tx. */
export function isNetworkAccepted(c: ClassifiedBroadcast): boolean {
  return c.outcome === "live" || c.outcome === "already_known";
}
