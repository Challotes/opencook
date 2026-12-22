/**
 * Server send-ledger resolver (Batch C). Finishes every signed server payment
 * (free boost, post log) that has not settled:
 *
 *   1. record pass  — every `live` entry → recordFreeBoot / recordPostLog
 *                     (covers a crash between "went live" and "recorded", and
 *                     entries revived by a conflict-follow). No network, no mutex.
 *   2. kill-switch  — if spending is disabled, STOP here (decision 6): held
 *                     entries wait, nothing is re-sent, nothing expires.
 *   3. resend pass  — under the wallet mutex, up to 3 DUE pending/held entries,
 *                     oldest first, re-sent BYTE-IDENTICALLY (EF hex), classified
 *                     and applied by the shared rules (send-flow.ts). Backoff 15s
 *                     doubling to 5 min. Stops early on a non-answer (ARC
 *                     unreachable costs one timeout, not three).
 *   4. record pass again (newly live / revived entries).
 *   5. 24h bound    — `expire(attempted)`: only entries the network really
 *                     answered about this pass (`networkAnswered`), or live ones
 *                     a record attempt was made for. Same rule as the browser.
 *   6. alerts       — `[OpenCook ALERT]` for a free boost that was released or
 *                     finalised unrecorded.
 *   7. retention    — final rows older than 7 days deleted, at most hourly.
 *
 * Driven by ambient traffic (`ambientTick`: GET /api/posts every ~5s per open
 * tab, createPost, bootPost) — no timer, no worker, matching the anchor sweep.
 * NEVER builds a new payment and never needs to sign anything.
 */

import { Transaction } from "@bsv/sdk";
import { recordArcClassified } from "@/lib/arc-status-stats";
import { db as defaultDb } from "@/lib/db";
import { processGlobal } from "@/lib/process-global";
import { recordFreeBoot } from "@/services/fairness/boot-orchestrator";
import { sweepOrphans } from "./anchor-sweep";
import { activeProvider } from "./broadcast-provider";
import { shadowAfterArcSuccess } from "./broadcaster-shadow";
import { recordPostLog } from "./onchain";
import { networkAnswered, sendOnce } from "./send-flow";
import type { SendEntry } from "./send-ledger";
import { applyServerBroadcastConfig } from "./server-broadcast-config";
import { type ServerLedger, serverLedgerFor } from "./server-ledger";
import { isServerSpendDisabled, withWalletMutex } from "./wallet";
import { wocGetText } from "./woc-fetch";

type DB = ServerLedger["db"];

const _timing = {
  resendTimeoutMs: 15_000,
  maxResendsPerPass: 3,
  baseBackoffMs: 15_000,
  maxBackoffMs: 5 * 60_000,
  retentionEveryMs: 60 * 60_000,
  /** Step 6b: ask WhatsOnChain about an unsettled Broadcaster payment this old. */
  minedCheckAfterMs: 15 * 60_000,
  /**
   * Step 6b: stop starting new resends once a pass has run this long. A pass
   * holds the wallet mutex, and with provisional answers it no longer stops
   * early, so a slow Broadcaster could otherwise hold it for ~3 × (15s + 10s).
   */
  passBudgetMs: 20_000,
};

/**
 * Is exactly this txid in a block, per WhatsOnChain? (broadcaster steps 6b +
 * gate 3). Three answers, so "couldn't tell" is never mistaken for "no":
 *   "mined"      WoC returns the SAME txid with blockheight > 0 and ≥1 confirmation;
 *   "mempool"    WoC has this txid but not in a block yet (it may still be mined);
 *   "not_mined"  WoC answered: unknown tx (404);
 *   "unknown"    WoC unreachable / busy after retries / unreadable / txid mismatch.
 * Never throws.
 */
export type WocMinedState = "mined" | "mempool" | "not_mined" | "unknown";
export async function wocMinedState(txid: string): Promise<WocMinedState> {
  if (!/^[0-9a-f]{64}$/.test(txid)) return "unknown";
  try {
    const res = await wocGetText(
      `https://api.whatsonchain.com/v1/bsv/main/tx/hash/${txid}`,
      "tx-info"
    );
    if (res.status === 404) return "not_mined";
    if (!res.ok) return "unknown";
    const d = JSON.parse(res.text) as {
      txid?: unknown;
      blockheight?: unknown;
      confirmations?: unknown;
    };
    if (d.txid !== txid) return "unknown";
    const inBlock =
      typeof d.blockheight === "number" &&
      d.blockheight > 0 &&
      typeof d.confirmations === "number" &&
      d.confirmations >= 1;
    return inBlock ? "mined" : "mempool";
  } catch {
    return "unknown";
  }
}

/** True only when WhatsOnChain confirms this txid is in a block. */
export async function isMinedOnWoc(txid: string): Promise<boolean> {
  return (await wocMinedState(txid)) === "mined";
}

/** Test seam. */
export function __setResolverTimingForTests(t: Partial<typeof _timing>): void {
  Object.assign(_timing, t);
}

// Process-wide (lib/process-global.ts): ambientTick is fired from both the
// action layer and the route layer, which load separate module copies in
// production; single-flight + the retention clock are meant to be one per process.
const _proc = processGlobal("serverResolver", () => ({
  tick: null as Promise<void> | null,
  lastRetentionAt: 0,
}));

export interface ResolveReport {
  recorded: number;
  resent: number;
  expired: string[];
  paused: boolean;
}

/** Record one live entry. Returns true if it recorded. Throws on a DB error. */
function recordEntry(db: DB, ledger: ServerLedger, e: SendEntry): boolean {
  if (e.kind === "free_boot") return recordFreeBoot(db, e.txid, ledger);
  if (e.kind === "post_log") return recordPostLog(db, e.txid, ledger);
  return false;
}

function recordPass(db: DB, ledger: ServerLedger, attempted: Set<string>): number {
  let n = 0;
  for (const e of ledger.unresolved()) {
    if (e.state !== "live") continue;
    // A record attempt is this entry's "answer": after 24h a live entry that
    // still cannot be recorded is finalised unrecorded (with an alert).
    attempted.add(e.txid);
    try {
      if (recordEntry(db, ledger, e)) n++;
    } catch (err) {
      console.error(`OpenCook resolver: could not record live ${e.kind} ${e.txid}`, err);
    }
  }
  return n;
}

async function resendPass(ledger: ServerLedger, attempted: Set<string>): Promise<number> {
  return withWalletMutex(async () => {
    const t = Date.now();
    const due = ledger
      .unresolved()
      .filter((e) => (e.state === "pending" || e.state === "held") && (e.nextSendAt ?? 0) <= t)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, _timing.maxResendsPerPass);
    let sent = 0;
    const passStart = Date.now();
    for (const d of due) {
      if (Date.now() - passStart >= _timing.passBudgetMs) break;
      // Re-read under the mutex: an inline send may have just resolved it.
      const e = ledger.get(d.txid);
      if (!e || !(e.state === "pending" || e.state === "held")) continue;
      let tx: Transaction;
      try {
        tx = e.ef ? Transaction.fromHexEF(e.ef) : Transaction.fromHex(e.rawTx);
      } catch (err) {
        // Can never be sent — counts as attempted so the 24h bound still frees it.
        attempted.add(e.txid);
        console.error(`OpenCook resolver: stored tx ${e.txid} unparseable — left for expiry`, err);
        continue;
      }
      // A `pending` entry found here was sent but its answer never applied
      // (crash mid-send) — that counts as a non-answer (H2).
      if (e.state === "pending" && !e.hadNonAnswer) ledger.update(e.txid, { hadNonAnswer: true });
      let c = await sendOnce(tx, { timeoutMs: _timing.resendTimeoutMs, kind: e.kind });
      // Which service handled it: the answer's own label, else (a sendOnce
      // timeout has none) the one selected for this kind.
      const via = c.provider ?? activeProvider(e.kind).name;
      // Broadcaster steps 6b + gate 3: a Broadcaster answer is checked against
      // WhatsOnChain before it can decide anything final:
      //  - an answer that would count (answered: rejected, conflict, "not final",
      //    no-verdict) is checked at ANY age: an ARC-sent tx that is already
      //    mined must never be finalised as rejected / "spent elsewhere";
      //  - an unsettled (provisional) answer is checked once 15+ min old (the
      //    Broadcaster may never report MINED for it).
      // Mined → live through the normal rules. WoC couldn't tell → never let
      // that answer finalise or release it: held, not answered.
      if (via === "broadcaster" && c.outcome !== "live" && c.outcome !== "already_known") {
        const wouldCount = c.answered === true;
        const oldEnough = Date.now() - e.createdAt >= _timing.minedCheckAfterMs;
        if (wouldCount || oldEnough) {
          const w = await wocMinedState(e.txid);
          if (w === "mined") {
            c = {
              outcome: "live",
              answered: true,
              provider: "broadcaster",
              competingTxs: [],
              code: "WOC_MINED",
              description: "in a block (WhatsOnChain)",
            };
          } else if ((w === "unknown" || w === "mempool") && wouldCount) {
            // Couldn't confirm it isn't (or won't be) mined: never let this
            // answer finalise or release it.
            c = {
              outcome: "indeterminate",
              answered: false,
              provider: "broadcaster",
              competingTxs: [],
              code: c.code,
              description: `kept: WhatsOnChain unreachable (${c.description})`.slice(0, 200),
            };
          }
        }
      }
      // LOG-ONLY (F1 evidence): ARC answers only.
      if (via !== "broadcaster") recordArcClassified("server_send", c, "resolver_resend");
      // Step 8, shadow mode (OFF unless BSV_BROADCASTER_SHADOW): log-only, never awaited.
      if (via !== "broadcaster") shadowAfterArcSuccess(tx, e.kind, c.outcome);
      sent++;
      const answered = networkAnswered(c);
      if (answered) attempted.add(e.txid);
      ledger.apply(ledger.get(e.txid) ?? e, c);
      const after = ledger.get(e.txid);
      if (after && (after.state === "pending" || after.state === "held")) {
        const n = (after.sendFailures ?? 0) + 1;
        const delay = Math.min(_timing.baseBackoffMs * 2 ** (n - 1), _timing.maxBackoffMs);
        ledger.update(e.txid, { sendFailures: n, nextSendAt: Date.now() + delay });
      }
      // ARC/Broadcaster unreachable / timing out — don't burn the pass. A
      // provisional answer (the network answered; the tx isn't settled) is not
      // that, so the other due entries still get their turn.
      if (!answered && !c.provisional) break;
    }
    return sent;
  });
}

/** One resolver pass (see the file header). Never throws for a single entry. */
export async function resolveServerSends(db: DB = defaultDb): Promise<ResolveReport> {
  // Which service each server payment kind uses (broadcaster step 6; unset = ARC).
  applyServerBroadcastConfig();
  const ledger = serverLedgerFor(db);
  const attempted = new Set<string>();
  let recorded = recordPass(db, ledger, attempted);

  if (isServerSpendDisabled()) {
    // Decision 6: no re-sends while spending is disabled; nothing expires
    // (an expiry needs a network answer). Recording above moved no money.
    return { recorded, resent: 0, expired: [], paused: true };
  }

  const resent = await resendPass(ledger, attempted);
  recorded += recordPass(db, ledger, attempted);

  const expired = ledger.expire(attempted);
  for (const txid of expired) {
    const e = ledger.get(txid);
    if (e?.kind === "free_boot") {
      console.error(
        `[OpenCook ALERT] free boost ${txid} (post ${e.postId}) ${
          e.state === "released"
            ? "was not confirmed live within 24h — released (not recorded, grant not refunded)"
            : "went live but could not be recorded within 24h"
        }`
      );
    } else if (e) {
      console.warn(
        `OpenCook resolver: post-log ${txid} expired (${e.state}); the sweep re-anchors`
      );
    }
  }

  if (Date.now() - _proc.lastRetentionAt >= _timing.retentionEveryMs) {
    _proc.lastRetentionAt = Date.now();
    try {
      ledger.deleteOldFinals();
    } catch (err) {
      console.error("OpenCook resolver: retention cleanup failed", err);
    }
  }

  return { recorded, resent, expired, paused: false };
}

/**
 * Ambient clock: resolver pass, then one anchor-sweep step. Single-flight,
 * fire-and-forget, never throws. Safe to call on every request.
 */
export function ambientTick(db: DB = defaultDb): Promise<void> {
  if (_proc.tick) return _proc.tick;
  _proc.tick = (async () => {
    try {
      await resolveServerSends(db);
    } catch (e) {
      console.error("OpenCook resolver: pass failed", e);
    }
    await sweepOrphans(db);
  })().finally(() => {
    _proc.tick = null;
  });
  return _proc.tick;
}
