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
 *   rejected       Definitive: this tx can never be accepted. ALLOW-LIST ONLY
 *                  (REJECT_STATUSES + REJECT_CODES below) — releasing coins on
 *                  a guess is how a live payment gets rebuilt. Its inputs may
 *                  be released.
 *   indeterminate  We don't know (thrown network error, timeout, 5xx, 429,
 *                  460, 462 "missing inputs", any 4xx NOT on the allow-list,
 *                  anything unrecognised). Treat like held: re-send the same
 *                  bytes, never rebuild, never release early.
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
  /**
   * rejected only: true when the rejection is about the tx BYTES themselves
   * (461 / 463 / 464 / MALFORMED / INVALID) and so holds forever. false for a
   * time/policy-dependent rejection (465 fee, 467–469 ancestors/BUMPs, 471–474
   * policy, a bare REJECTED) — the same bytes may have been, or may become,
   * acceptable. A payment that EVER had a non-answer must not release its
   * inputs on such a rejection (see isReleasableRejection).
   */
  byteIntrinsic?: boolean;
  /**
   * Did the network give a REAL answer about THIS tx (see send-flow
   * `networkAnswered`)? Set by every provider's classifier. For ARC: true for
   * every outcome except indeterminate, and for indeterminate only on the
   * tx-specific ARC codes 460/462 (read from `code` only). Optional so a
   * hand-built result still works (networkAnswered falls back to that rule).
   * Any copy that changes `outcome` must drop or recompute it.
   */
  answered?: boolean;
  /**
   * The network IS answering, but this tx is not settled yet (BSV Broadcaster:
   * received / accepted by one node, not yet seen by several). Always with
   * answered:false. Read ONLY by the server resolver's stop-the-pass rule; never
   * by networkAnswered or expiry. ARC never sets it.
   */
  provisional?: true;
  /** Which service actually answered (set by the providers; absent = legacy ARC path). */
  provider?: "arc" | "broadcaster";
}

/** Rejection codes that are properties of the tx bytes (hold regardless of time/policy). */
const INTRINSIC_REJECT_CODES = new Set([461, 463, 464]);
const INTRINSIC_REJECT_STATUSES = new Set(["MALFORMED", "INVALID"]);

/** ARC txStatus (or bare description) values that are definitive rejections. */
const REJECT_STATUSES = new Set(["MALFORMED", "INVALID", "REJECTED"]);

/**
 * ARC structured error codes that are DEFINITIVE about the tx bytes themselves
 * (ARC api spec, bitcoin-sv/arc `arc.yaml` — not vendored in this repo; the
 * vendored @bsv/sdk swagger only documents 400/401/409/422/429/500):
 *   461 unlocking scripts invalid · 463 malformed · 464 invalid outputs ·
 *   465 fee too low · 467 mined ancestors not found · 468 invalid BUMPs ·
 *   469 merkle-root validation failed · 471–474 cumulative-fee / policy
 *   validation failures.
 * Deliberately NOT here (→ indeterminate):
 *   460 "not extended format" — a property of how WE sent it (e.g. the server
 *       re-broadcasts plain hex), not of the tx; the same tx can be live.
 *   462 "inputs non-existent or spent" — ambiguous: a parent ARC hasn't seen
 *       yet (exactly the orphan case) looks identical to a spent input. It is
 *       NOT mapped to `conflict`: a conflict releases nothing but does flip the
 *       entry to rejected, and the competitor is unknown; re-sending the same
 *       bytes resolves it either way (live/already_known or a real 466/258).
 *   400/401/403/404/408/409/413/425/429 — transport/auth/policy answers about
 *       the REQUEST, not proof the tx can never be accepted.
 */
const REJECT_CODES = new Set([461, 463, 464, 465, 467, 468, 469, 471, 472, 473, 474]);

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
  const c = classifyArcResult(result);
  const code = c.code.trim();
  return { ...c, answered: c.outcome !== "indeterminate" || code === "460" || code === "462" };
}

function classifyArcResult(result: unknown): ClassifiedBroadcast {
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

  // 6. REJECTED — allow-list ONLY (see REJECT_CODES). Exact matches on
  //    structured fields; the description only counts when it IS the status word.
  const descU = description.trim().toUpperCase();
  const httpish = structuredStatusNumber(code, moreStatus);
  const statusReject =
    REJECT_STATUSES.has(codeU) || REJECT_STATUSES.has(txStatus) || REJECT_STATUSES.has(descU);
  const codeReject = httpish !== null && REJECT_CODES.has(httpish);
  if (statusReject || codeReject) {
    // Intrinsic only when every structured signal says "the bytes": an intrinsic
    // status/code and NO time/policy-dependent code alongside it. Unknown → not
    // intrinsic (the safe direction: keep the coins reserved).
    const intrinsicStatus =
      INTRINSIC_REJECT_STATUSES.has(codeU) ||
      INTRINSIC_REJECT_STATUSES.has(txStatus) ||
      INTRINSIC_REJECT_STATUSES.has(descU);
    const intrinsicCode = httpish !== null && INTRINSIC_REJECT_CODES.has(httpish);
    const dependentCode = codeReject && !intrinsicCode;
    return {
      outcome: "rejected",
      ...base,
      byteIntrinsic: (intrinsicStatus || intrinsicCode) && !dependentCode,
    };
  }

  // 7. Everything else (5xx, timeouts, 460, 462, other 4xx, MINED_IN_STALE_BLOCK,
  //    unknown) → indeterminate: re-send the same bytes, never release early.
  return { outcome: "indeterminate", ...base };
}

/**
 * May a payment's inputs be released on this rejection? Always for a
 * byte-intrinsic rejection. For a time/policy-dependent one (465, 467–469,
 * 471–474, bare REJECTED) only if the payment NEVER had a non-answer before
 * (held / indeterminate / timeout / an unanswered earlier send): after a
 * non-answer the same bytes may already be live somewhere, so releasing the
 * coins could let a later payment spend them twice. Keep it held instead; the
 * 24h bound frees it. (Phase 0 hotfix, H2.)
 */
export function isReleasableRejection(c: ClassifiedBroadcast, hadNonAnswer: boolean): boolean {
  if (c.outcome !== "rejected") return false;
  return c.byteIntrinsic === true || !hadNonAnswer;
}

/** live or already_known — the network has our exact tx. */
export function isNetworkAccepted(c: ClassifiedBroadcast): boolean {
  return c.outcome === "live" || c.outcome === "already_known";
}

/**
 * ARC's synchronous txStatus on a SUCCESS result, or null.
 *
 * The @bsv/sdk ARC broadcaster maps every HTTP 2xx to
 * `{status:"success", message:"<txStatus> <extraInfo>"}` — txStatus is not a
 * structured field on success, only the first word of `message` (literally
 * "STORED undefined" when there is no extraInfo). This returns that first
 * whitespace-delimited token when it looks like an ARC status (uppercase
 * letters and underscores, starting with a letter, ≤ 40 chars), else null.
 * Non-success → null.
 *
 * Pure. Used today ONLY for observability (lib/arc-status-stats.ts — the F1
 * evidence step); classifyBroadcast does NOT use it, so it changes no outcome.
 */
export function arcTxStatus(result: unknown): string | null {
  const r = asRecord(result);
  if (!r || result instanceof Error) return null;
  if (str(r.status).toLowerCase() !== "success") return null;
  const token = str(r.message).trim().split(/\s+/)[0] ?? "";
  return /^[A-Z][A-Z_]{0,39}$/.test(token) ? token : null;
}
