/**
 * Classifier for answers from the BSV Broadcaster (formerly "Arcade"), the
 * successor to legacy ARC. Broadcaster step 4 (DECISIONS "Broadcaster: a
 * switch with the BSV Broadcaster ready but off"). PURE and UNWIRED: nothing
 * calls it until the adapter exists (step 5), and that stays off until a flip.
 *
 * It maps one answer (a POST /tx or GET /tx/{txid} response, or a thrown
 * error / timeout) onto the SAME `ClassifiedBroadcast` the ledger already
 * understands, and ALWAYS sets `answered`. `answered` decides whether the
 * ledger's 24h bound may ever release the payment, so the rules below are
 * money rules, checked against the Broadcaster's source (v0.22) and real
 * answers captured from both public hosts (2026-12-21).
 *
 * Facts it relies on:
 * - Key on `txStatus`. A numeric `status` can be left over from an earlier
 *   write of the same row (seen live: 460 next to ACCEPTED_BY_NETWORK), so it
 *   only counts when txStatus is REJECTED, or on a POST 400 that has no
 *   txStatus at all.
 * - A POST never answers REJECTED. A validation failure is
 *   `400 {error, txid, reason, status?, title?, detail?}`; success is
 *   `202 {txid, status: 202, txStatus}` (that `status` is the HTTP code).
 * - The first answer is provisional (RECEIVED), even for both sides of a
 *   double spend: never treat it as paid.
 * - PENDING_RETRY means the Broadcaster is still re-trying (~24h on its own
 *   clock, which starts after ours): never let our 24h bound release it.
 * - REJECTED is not always final: "no network verdict after N…" means its
 *   re-tries ran out (the only Broadcaster answer that lets the 24h bound free
 *   a payment), 476 is the node's view, and "parent rejected" is about a parent.
 * - State is per instance: 404 means "this host never saw it", never a verdict.
 *
 * Unknown → indeterminate with answered:false: the payment stays reserved and
 * the same bytes are re-sent. That direction can only delay, never double-pay.
 */

import type { ClassifiedBroadcast } from "./broadcast-outcome";

/** One HTTP answer from the Broadcaster: status code + parsed JSON body. */
export interface BroadcasterAnswer {
  httpStatus: number;
  body: unknown;
}

/** txStatus values that are not an answer yet (the adapter keeps polling). */
export const BROADCASTER_PROVISIONAL: ReadonlySet<string> = new Set([
  "RECEIVED",
  "SENT_TO_NETWORK",
  "UNKNOWN",
  "STUMP_PROCESSING",
]);

/** txStatus values that mean the network has the tx. */
export const BROADCASTER_ACCEPTED: ReadonlySet<string> = new Set([
  "ACCEPTED_BY_NETWORK",
  "SEEN_ON_NETWORK",
  "SEEN_MULTIPLE_NODES",
  "MINED",
  "IMMUTABLE",
]);

/**
 * Not settled yet: provisional, or accepted by ONE node / heard once
 * (ACCEPTED_BY_NETWORK, SEEN_ON_NETWORK). The classifier still maps the
 * accepted ones to `live` (a pure mapping); the adapter (step 6b) only treats a
 * payment as done at SEEN_MULTIPLE_NODES / MINED / IMMUTABLE.
 */
export const BROADCASTER_UNSETTLED: ReadonlySet<string> = new Set([
  ...BROADCASTER_PROVISIONAL,
  "ACCEPTED_BY_NETWORK",
  "SEEN_ON_NETWORK",
]);

/** Rejection codes about the tx bytes themselves (hold forever). */
const INTRINSIC_CODES = new Set([461, 463, 464]);
/** Rejection codes that depend on time or policy (H2 keeps coins after a non-answer). */
const DEPENDENT_CODES = new Set([465, 467, 468, 469, 470, 471, 472, 473, 474, 475]);

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
/** A structured numeric code (number, or a string of exactly 3 digits). */
function codeOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^\d{3}$/.test(v.trim())) return Number(v.trim());
  return null;
}
function txids(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((t): t is string => typeof t === "string" && /^[0-9a-f]{64}$/i.test(t));
}

type Out = Omit<ClassifiedBroadcast, "answered"> & { answered: boolean };

function result(
  outcome: ClassifiedBroadcast["outcome"],
  answered: boolean,
  code: string,
  description: string,
  extra: Partial<Pick<ClassifiedBroadcast, "competingTxs" | "byteIntrinsic">> = {}
): Out {
  return {
    outcome,
    answered,
    code,
    description,
    competingTxs: extra.competingTxs ?? [],
    ...(extra.byteIntrinsic === undefined ? {} : { byteIntrinsic: extra.byteIntrinsic }),
  };
}

/** Classify one Broadcaster answer. Never throws. */
export function classifyBroadcasterAnswer(answer: unknown): Out {
  // 1. Thrown error / timeout / nothing usable.
  if (answer instanceof Error) return result("indeterminate", false, "", answer.message);
  const a = rec(answer);
  const http = a ? codeOf(a.httpStatus) : null;
  if (!a || http === null) return result("indeterminate", false, "", "");

  const body = rec(a.body);
  const txStatus = str(body?.txStatus).trim().toUpperCase();
  const extraInfo = str(body?.extraInfo);
  const detail = str(body?.detail) || str(body?.title) || str(body?.error);
  const description = extraInfo || detail || str(body?.reason);

  // 2. Transport / backpressure / auth / rate limit: no answer about the tx.
  if (http >= 500 || http === 429 || http === 401 || http === 403) {
    return result("indeterminate", false, String(http), description);
  }
  // 3. Per-instance state: "this host never saw it". Never a verdict.
  if (http === 404) return result("indeterminate", false, "404", description);

  // 4-8. A txStatus on a 2xx answer: key on it. (A txStatus inside a non-2xx
  // body is not trusted — it falls through to the 400 / catch-all rules.)
  if (txStatus && http >= 200 && http < 300) {
    if (BROADCASTER_PROVISIONAL.has(txStatus)) {
      return result("indeterminate", false, txStatus, description);
    }
    if (BROADCASTER_ACCEPTED.has(txStatus)) return result("live", true, txStatus, description);
    if (txStatus === "PENDING_RETRY") return result("held", false, txStatus, description);
    if (txStatus === "DOUBLE_SPEND_ATTEMPTED") {
      return result("conflict", true, txStatus, description, {
        competingTxs: txids(body?.competingTxs),
      });
    }
    if (txStatus === "REJECTED") {
      const status = codeOf(body?.status);
      const info = extraInfo.trim().toLowerCase();
      const code = status === null ? "REJECTED" : String(status);
      // Re-tries ran out: not a verdict, but the Broadcaster has stopped, so
      // the 24h bound may now free it.
      if (info.startsWith("no network verdict")) {
        return result("indeterminate", true, code, description);
      }
      if (status === 476) return result("indeterminate", false, code, description);
      // Wrong format (plain hex). Counted as an answer only once every send
      // is guaranteed EF (step 5); until then never release on it.
      if (status === 460) return result("indeterminate", false, code, description);
      if (info.startsWith("parent rejected")) {
        return result("indeterminate", false, code, description);
      }
      if (status === 466) {
        return result("conflict", true, code, description, {
          competingTxs: txids(body?.competingTxs),
        });
      }
      if (status !== null && INTRINSIC_CODES.has(status)) {
        return result("rejected", true, code, description, { byteIntrinsic: true });
      }
      return result("rejected", true, code, description, { byteIntrinsic: false });
    }
    // Unknown txStatus.
    return result("indeterminate", false, txStatus, description);
  }

  // 9. A POST validation failure: 400 with no txStatus. Its numeric status counts.
  if (http === 400) {
    const status = codeOf(body?.status);
    const code = status === null ? "400" : String(status);
    if (status !== null && INTRINSIC_CODES.has(status)) {
      return result("rejected", true, code, description, { byteIntrinsic: true });
    }
    if (status !== null && DEPENDENT_CODES.has(status)) {
      return result("rejected", true, code, description, { byteIntrinsic: false });
    }
    // 460 (not EF), 476 (node's view), or no / unknown code (incl. BEEF).
    return result("indeterminate", false, code, description);
  }

  // 10. Anything else.
  return result("indeterminate", false, String(http), description);
}
