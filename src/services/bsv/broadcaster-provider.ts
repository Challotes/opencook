/**
 * The BSV Broadcaster provider (broadcaster step 5): built, tested and OFF.
 * `activeProvider` (broadcast-provider.ts) does NOT return it, so nothing live
 * uses it until a later step adds the setting (DECISIONS "Broadcaster: a
 * switch with the BSV Broadcaster ready but off"). Answers are read by
 * `classifyBroadcasterAnswer` (src/lib/broadcaster-outcome.ts).
 *
 * One `send` call, within a budget of (timeoutMs ?? 20s) − 1s, with every
 * request aborted at the budget (in the browser this is the only deadline):
 *   0. No Extended Format (an input without its source tx) → hand the payment
 *      to legacy ARC unchanged. The Broadcaster refuses anything but EF.
 *   1. GET first. A known, settled row is returned as is: a POST of an
 *      accepted / pending-retry row publishes nothing, so nothing is missed.
 *      404, RECEIVED, or a REJECTED 460 intake row → POST. A REJECTED
 *      "no network verdict" → POST once more (the re-send ARC would do), and
 *      if it does not go live, return that no-verdict answer.
 *   2. POST the EF AT MOST ONCE per call, then poll GET until a real answer
 *      or the budget runs out. A 404 while polling just means keep polling.
 *   3. REJECTED is not final at the Broadcaster: a REJECTED read back from a
 *      row that is not about the bytes becomes "indeterminate, answered" (the
 *      payment stays held, coins reserved; never released as rejected).
 *   4. A conflict (466): only a competitor this instance reports seen by several
 *      nodes or mined is followed (never our own txid). With none confirmed →
 *      "indeterminate, answered" (kept watched and reserved, recorded if ours
 *      wins), never the final "spent elsewhere" path.
 * It may throw (network error); `sendOnce` turns that into indeterminate.
 */

import type { ClassifiedBroadcast } from "@/lib/broadcast-outcome";
import {
  BROADCASTER_PROVISIONAL,
  BROADCASTER_UNSETTLED,
  type BroadcasterAnswer,
  classifyBroadcasterAnswer,
} from "@/lib/broadcaster-outcome";
import { arcProvider, type BroadcastProvider } from "./broadcast-provider";

/** An answer before the provider label is added in `send`. */
type Answer = ClassifiedBroadcast & { answered: boolean };

import { getTx, postTx } from "./broadcaster-client";

type BsvTx = import("@bsv/sdk").Transaction;

const DEFAULT_TIMEOUT_MS = 20_000;
const MARGIN_MS = 1_000;
const MAX_COMPETITOR_CHECKS = 3;
/**
 * A competitor counts as the winner only when stronger than "accepted": two
 * nodes can each accept one side of a double spend, so ACCEPTED_BY_NETWORK /
 * SEEN_ON_NETWORK on a competitor is not proof our payment lost.
 */
const COMPETITOR_CONFIRMED: ReadonlySet<string> = new Set([
  "SEEN_MULTIPLE_NODES",
  "MINED",
  "IMMUTABLE",
]);

const _timing = { pollDelaysMs: [500, 1_000, 2_000, 3_000] };
/** Test seam: shrink poll delays. */
export function __setBroadcasterTimingForTests(t?: Partial<typeof _timing>): void {
  _timing.pollDelaysMs = t?.pollDelaysMs ?? [500, 1_000, 2_000, 3_000];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function bodyOf(a: BroadcasterAnswer): Record<string, unknown> | null {
  const b = a.body;
  return b !== null && typeof b === "object" && !Array.isArray(b)
    ? (b as Record<string, unknown>)
    : null;
}
/** txStatus, only on a 2xx answer (same rule as the classifier). */
function txStatusOf(a: BroadcasterAnswer): string {
  if (a.httpStatus < 200 || a.httpStatus >= 300) return "";
  const s = bodyOf(a)?.txStatus;
  return typeof s === "string" ? s.trim().toUpperCase() : "";
}
function numericStatusOf(a: BroadcasterAnswer): number | null {
  const s = bodyOf(a)?.status;
  if (typeof s === "number" && Number.isInteger(s)) return s;
  if (typeof s === "string" && /^\d{3}$/.test(s.trim())) return Number(s.trim());
  return null;
}
function isNoVerdict(a: BroadcasterAnswer): boolean {
  if (txStatusOf(a) !== "REJECTED") return false;
  const info = bodyOf(a)?.extraInfo;
  return typeof info === "string" && info.trim().toLowerCase().startsWith("no network verdict");
}
const isPending = (a: BroadcasterAnswer) =>
  a.httpStatus === 404 || BROADCASTER_PROVISIONAL.has(txStatusOf(a));

export const broadcasterProvider: BroadcastProvider = {
  name: "broadcaster",
  async send(tx, { timeoutMs }) {
    let ef: string;
    try {
      ef = tx.toHexEF();
    } catch {
      // 0. Not sendable to the Broadcaster: legacy ARC takes plain hex.
      return arcProvider.send(tx, { timeoutMs });
    }
    const txid = tx.id("hex") as string;
    const budget = Math.max(0, (timeoutMs ?? DEFAULT_TIMEOUT_MS) - MARGIN_MS);
    const deadline = Date.now() + budget;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budget);
    try {
      return { ...(await run(tx, txid, ef, deadline, controller.signal)), provider: "broadcaster" };
    } finally {
      clearTimeout(timer);
    }
  },
};

const NOT_ANSWERED = (description: string): Answer => ({
  outcome: "indeterminate",
  answered: false,
  competingTxs: [],
  code: "",
  description,
});

/** Accepted by one node / heard once, or still provisional: not done yet (step 6b). */
const isUnsettled = (a: BroadcasterAnswer) => BROADCASTER_UNSETTLED.has(txStatusOf(a));
/** A network node holds it (accepted / heard once), more than "the Broadcaster received it". */
const isNodeHeld = (a: BroadcasterAnswer) =>
  isUnsettled(a) && !BROADCASTER_PROVISIONAL.has(txStatusOf(a));

/** "The network answers, this tx just isn't settled": held, NOT answered (never released). */
const PROVISIONAL = (a: BroadcasterAnswer): Answer => ({
  outcome: "indeterminate",
  answered: false,
  provisional: true,
  competingTxs: [],
  code: txStatusOf(a),
  description: "not settled yet (waiting until seen by several nodes)",
});

async function run(
  _tx: BsvTx,
  txid: string,
  ef: string,
  deadline: number,
  signal: AbortSignal
): Promise<Answer> {
  const left = () => deadline - Date.now();

  // 1. GET first.
  const first = await getTx(txid, signal);
  let noVerdict: Answer | null = null;
  const needsPost =
    isPending(first) ||
    (txStatusOf(first) === "REJECTED" && numericStatusOf(first) === 460) ||
    isNoVerdict(first);
  if (isNoVerdict(first)) noVerdict = classifyBroadcasterAnswer(first);
  // Accepted by one node / heard once: not done. One GET only (no polling on a
  // pass that didn't POST), so a stuck entry can't hold the wallet mutex.
  if (!needsPost && isUnsettled(first)) return PROVISIONAL(first);
  if (!needsPost) return finish(first, txid, deadline, signal);

  // 2. POST once.
  if (left() <= 0) return noVerdict ?? NOT_ANSWERED("broadcaster: budget used before POST");
  const posted = await postTx(ef, signal);
  let last: BroadcasterAnswer = posted;
  // Did any answer in THIS call show a node holding it (accepted / seen once)?
  // If so, a later 5xx / 404 / timeout must never fall back to an answer that
  // could let the 24h bound release it.
  let sawNodeHeld = isNodeHeld(posted);
  if (
    posted.httpStatus >= 200 &&
    posted.httpStatus < 300 &&
    (isPending(posted) || isUnsettled(posted))
  ) {
    // Poll (only after OUR POST) until settled or the budget is gone.
    for (let i = 0; ; i++) {
      const d = _timing.pollDelaysMs[Math.min(i, _timing.pollDelaysMs.length - 1)];
      if (left() <= d) break;
      await sleep(d);
      let g: BroadcasterAnswer;
      try {
        g = await getTx(txid, signal);
      } catch (e) {
        if (signal.aborted) break;
        throw e;
      }
      last = g;
      if (isNodeHeld(g)) sawNodeHeld = true;
      if (g.httpStatus !== 404 && !isUnsettled(g)) break;
    }
  }
  // Still provisional / accepted by one node at the end: held, never released.
  // This wins over a remembered "no network verdict" (a node holds it now).
  if (isUnsettled(last)) return PROVISIONAL(last);
  const result = await finish(last, txid, deadline, signal);
  // A node held it during this call and nothing final followed (a 5xx, a 404,
  // a not-final REJECTED…): still held, never answered.
  if (
    sawNodeHeld &&
    result.outcome !== "live" &&
    result.outcome !== "already_known" &&
    result.outcome !== "rejected" &&
    result.outcome !== "conflict"
  ) {
    return PROVISIONAL(last);
  }
  if (noVerdict && result.outcome !== "live" && result.outcome !== "already_known") {
    return noVerdict;
  }
  return result;
}

/** Classify, then apply the not-final REJECTED and conflict rules. */
async function finish(
  a: BroadcasterAnswer,
  txid: string,
  deadline: number,
  signal: AbortSignal
): Promise<Answer> {
  const c = classifyBroadcasterAnswer(a);

  // 3. A REJECTED row that is not about the bytes is not final.
  if (c.outcome === "rejected" && !c.byteIntrinsic && txStatusOf(a) === "REJECTED") {
    return {
      ...c,
      outcome: "indeterminate",
      answered: true,
      byteIntrinsic: undefined,
      description: `not final: ${c.description}`.trim(),
    };
  }

  // 4. Conflict: follow a competitor only when this instance confirms it
  //    was seen by several nodes or mined. Our own txid is never "confirmed"
  //    here (the row we read IS ours and says REJECTED), so a conflict set
  //    that lists us is just an unconfirmed conflict.
  if (c.outcome === "conflict") {
    const confirmed: string[] = [];
    for (const comp of c.competingTxs.filter((t) => t !== txid).slice(0, MAX_COMPETITOR_CHECKS)) {
      if (deadline - Date.now() <= 0) break;
      try {
        const g = await getTx(comp, signal);
        if (COMPETITOR_CONFIRMED.has(txStatusOf(g))) confirmed.push(comp);
      } catch {
        if (signal.aborted) break;
      }
    }
    if (confirmed.length === 0) {
      return {
        outcome: "indeterminate",
        answered: true,
        competingTxs: [],
        code: c.code,
        description: `conflict, competitor not confirmed: ${c.description}`.trim(),
      };
    }
    return { ...c, competingTxs: confirmed };
  }
  return c;
}
