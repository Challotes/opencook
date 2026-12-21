/**
 * Shared send rules — the ONE place a signed payment's ledger state changes on
 * a broadcast answer, for the browser (client-boot.ts: paid boosts,
 * consolidation) AND the server wallet (wallet.ts / server-resolver.ts: free
 * boosts, post logging). DECISIONS.md "Send ledger: a signed payment owns its
 * coins; never rebuild, resend the same tx" + "Server wallet adopts the send
 * ledger (Batch C)".
 *
 * Moved verbatim out of client-boot.ts (Batch C, step C0) so both sides run the
 * same rules. Two hooks carry the only differences:
 *   needsRecord  — does a network-accepted entry still need recording?
 *                  browser: only `boot` (consolidation has nothing to record);
 *                  server:  every kind (free boosts AND post logs are recorded).
 *   onAccepted   — side effect when an entry goes live (browser: its legacy
 *                  `_spent` set; server: none).
 *
 * Pure apart from the broadcast provider (./broadcast-provider), whose ARC
 * provider calls the `broadcastTx` seam in ./broadcast (one mock point for
 * tests on both sides).
 */

import {
  type ClassifiedBroadcast,
  classifyBroadcast,
  isReleasableRejection,
} from "@/lib/broadcast-outcome";
import { activeProvider, type SendKind } from "./broadcast-provider";
import type { SendEntry, SendLedger } from "./send-ledger";

type BsvTx = import("@bsv/sdk").Transaction;

/**
 * Broadcast once, never throwing: a thrown network error — or, when
 * `timeoutMs` is given, no answer within it — is an `indeterminate` outcome
 * (code "" → not a network answer). A timeout does NOT cancel the broadcast:
 * the tx may still land, which is exactly why it is indeterminate.
 *
 * The provider is chosen by `activeProvider(kind)` (broadcast-provider.ts;
 * ARC only today). The deadline and the never-throw rule live HERE, once, for
 * every provider. `kind` lets a later switch move one kind of payment at a
 * time; it is ignored for now.
 */
export async function sendOnce(
  tx: BsvTx,
  opts: { timeoutMs?: number; kind?: SendKind } = {}
): Promise<ClassifiedBroadcast> {
  try {
    const p = activeProvider(opts.kind).send(tx, { timeoutMs: opts.timeoutMs });
    if (!opts.timeoutMs) return await p;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("broadcast timed out")), opts.timeoutMs);
    });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return classifyBroadcast(e instanceof Error ? e : new Error(String(e)));
  }
}

export interface OrphanResendOptions {
  /** In-place re-sends of the SAME tx while ARC answers "held". */
  retries: number;
  /** Delay between those re-sends (ms). */
  delayMs: number;
  /** Per-broadcast deadline (see sendOnce). */
  timeoutMs?: number;
  /** What is being paid (see sendOnce); ignored for now. */
  kind?: SendKind;
  /** Called before each re-send: the previous send was a non-answer (H2). */
  onNonAnswer?: (txid: string) => void;
  onRetry?: () => void;
}

/**
 * Broadcast a signed tx; while ARC holds it as an orphan, re-send the SAME tx a
 * few times in place (cheap, idempotent). Whatever the outcome after that, the
 * caller follows the ledger rules — never a rebuild.
 */
export async function sendWithOrphanResend(
  tx: BsvTx,
  label: string,
  opts: OrphanResendOptions
): Promise<ClassifiedBroadcast> {
  let c = await sendOnce(tx, { timeoutMs: opts.timeoutMs, kind: opts.kind });
  for (let i = 0; i < opts.retries && c.outcome === "held"; i++) {
    // This send got a non-answer: remember it before re-sending, so a later
    // time/policy-dependent rejection cannot release the inputs (H2).
    opts.onNonAnswer?.(tx.id("hex") as string);
    console.log(
      `[${label}] Parent in orphan mempool — re-sending same tx ${i + 1}/${opts.retries}`
    );
    opts.onRetry?.();
    await new Promise((r) => setTimeout(r, opts.delayMs));
    c = await sendOnce(tx, { timeoutMs: opts.timeoutMs, kind: opts.kind });
  }
  return c;
}

/**
 * Did the network give a REAL answer about this tx? Anything but indeterminate
 * is one. Of the indeterminate answers, ONLY the tx-specific ARC codes 460/462
 * count (ARC answered about the tx itself, e.g. forever for a tx whose parent
 * vanished, and the 24h bound must still be able to free it). Generic 4xx
 * (400/401/403/404/409/413/425 — auth, routing, policy, proxy) say nothing
 * about the tx: an ARC outage or moved endpoint answering 401/404 to everything
 * must NOT release a payment that may be live (that would unblock its post and
 * let a retry pay twice). Offline / timeouts / 5xx (the SDK reports a thrown
 * fetch as code "500") are not answers either (M1).
 */
export function networkAnswered(c: ClassifiedBroadcast): boolean {
  if (c.answered !== undefined) return c.answered;
  // Legacy rule for results built without the flag (same as ARC's classifier).
  if (c.outcome !== "indeterminate") return true;
  const code = c.code.trim();
  return code === "460" || code === "462";
}

export type AppliedOutcome =
  | { kind: "live" }
  | { kind: "pending"; txid: string }
  | { kind: "rejected"; detail: string }
  | { kind: "conflict_foreign"; detail: string };

export interface OutcomeHooks {
  /**
   * A network-accepted entry that still needs recording goes to `live` (the
   * resolver records it, then marks it confirmed); one with nothing to record
   * goes straight to `confirmed`. Used at BOTH places an entry becomes
   * network-accepted: its own live answer, and a revival as the competitor of
   * a conflict (H1 — a revived server free boost must be recorded, never
   * silently confirmed).
   */
  needsRecord: (e: SendEntry) => boolean;
  /** Side effect when `entry` itself goes live / already-known. */
  onAccepted?: (e: SendEntry) => void;
  now?: () => number;
}

/**
 * Apply a classified broadcast to a ledger entry. The ONLY place a payment's
 * state changes on a broadcast answer (boots, consolidation, free boosts, post
 * logs, both resolvers).
 */
export function applyOutcome(
  ledger: SendLedger,
  entry: SendEntry,
  c: ClassifiedBroadcast,
  hooks: OutcomeHooks
): AppliedOutcome {
  const now = (hooks.now ?? Date.now)();
  const acceptedState = (e: SendEntry) => (hooks.needsRecord(e) ? "live" : "confirmed");
  // No backwards state moves (audit F2). Re-read the entry: an answer that
  // arrives after the entry is already network-accepted (a stale resend
  // answer, another tab or process that got there first) must never release
  // its inputs or demote it. Confirmed is final; a live entry only stays live.
  // Single-tab browser flows never hit this: they only apply outcomes to
  // entries they just wrote or just re-read as pending/held.
  const current = ledger.get(entry.txid);
  if (
    current &&
    (current.state === "confirmed" ||
      (current.state === "live" && c.outcome !== "live" && c.outcome !== "already_known"))
  ) {
    return { kind: "live" };
  }
  switch (c.outcome) {
    case "live":
    case "already_known": {
      // Nothing to record (e.g. consolidation) → straight to confirmed.
      ledger.setState(entry.txid, acceptedState(entry), {
        lastSentAt: now,
      });
      // Our OTHER unresolved payments spending any of the same coins can never
      // confirm now (held-vs-held siblings: the first to go live wins). Their
      // inputs shared with this one stay reserved via this live entry.
      for (const o of ledger.sharingInputs(entry.txid, entry.inputs)) {
        if (o.state === "pending" || o.state === "held") {
          ledger.setState(o.txid, "rejected", {
            lastSentAt: now,
            note: `conflict: lost to own tx ${entry.txid}`,
          });
        }
      }
      hooks.onAccepted?.(entry);
      return { kind: "live" };
    }
    case "held":
    case "indeterminate":
      ledger.setState(entry.txid, "held", {
        lastSentAt: now,
        hadNonAnswer: true,
        note: `${c.outcome}: ${c.code} ${c.description}`.trim().slice(0, 200),
      });
      return { kind: "pending", txid: entry.txid };
    case "rejected": {
      // H2: a time/policy-dependent rejection after an earlier non-answer is NOT
      // proof the payment is dead (the same bytes may already be live). Keep it
      // held — inputs reserved, post blocked — until it resolves or the 24h bound.
      const hadNonAnswer = (ledger.get(entry.txid) ?? entry).hadNonAnswer === true;
      if (!isReleasableRejection(c, hadNonAnswer)) {
        ledger.setState(entry.txid, "held", {
          lastSentAt: now,
          hadNonAnswer: true,
          note: `rejected after a non-answer (kept held): ${c.code} ${c.description}`
            .trim()
            .slice(0, 200),
        });
        return { kind: "pending", txid: entry.txid };
      }
      ledger.setState(entry.txid, "rejected", {
        lastSentAt: now,
        note: `rejected: ${c.code} ${c.description}`.trim().slice(0, 200),
      });
      return { kind: "rejected", detail: `${c.code} ${c.description}`.trim() };
    }
    case "conflict": {
      const ours = ledger.findAny(c.competingTxs).filter((e) => e.txid !== entry.txid);
      if (ours.length > 0) {
        // The competitor IS one of our own signed payments — follow it. It is in
        // the mempool, so it is live: re-reserve its inputs and let the resolver
        // record it. This entry is the dead duplicate. NEVER rebuild.
        ledger.setState(entry.txid, "rejected", {
          lastSentAt: now,
          note: `conflict: lost to own tx ${ours[0].txid}`,
        });
        for (const o of ours) {
          if (o.state !== "live" && o.state !== "confirmed") {
            // H1: the same needsRecord rule as the live branch above.
            ledger.setState(o.txid, acceptedState(o), {
              lastSentAt: now,
              note: "revived: seen as a competing tx in the mempool",
            });
          }
        }
        return { kind: "pending", txid: ours[0].txid };
      }
      // ARC conflict bodies (466 / "conflict") often carry NO competingTxs. If
      // another of OUR payments spends any of the same coins, that payment is
      // the competitor (two tabs, or a resend raced a rebuild) — never rebuild.
      const siblings = ledger.sharingInputs(entry.txid, entry.inputs);
      if (siblings.length > 0) {
        const winner = siblings.find((o) => o.state === "live" || o.state === "confirmed");
        if (winner) {
          // A sibling is network-accepted → it won; this entry is the dead duplicate.
          ledger.setState(entry.txid, "rejected", {
            lastSentAt: now,
            note: `conflict: shares inputs with own tx ${winner.txid}`,
          });
          return { kind: "pending", txid: winner.txid };
        }
        // Only pending/held siblings: ARC may call BOTH sides DOUBLE_SPEND until
        // one mines, so THIS entry may be the winner. Stay held (inputs reserved,
        // post blocked); the resolver re-sends both, the first to classify
        // live/already_known wins and rejects the rest (live case above). Two
        // siblings that never go live are both released by the 24h bound.
        ledger.setState(entry.txid, "held", {
          lastSentAt: now,
          hadNonAnswer: true,
          note: `conflict: shares inputs with own unresolved tx ${siblings[0].txid}`,
        });
        return { kind: "pending", txid: entry.txid };
      }
      // Spent by a tx we don't know (another device / wallet). The coin is gone:
      // keep it out of selection, do NOT rebuild automatically, and keep the
      // post blocked from "tap to retry" for FOREIGN_CONFLICT_COOLDOWN_MS
      // (SendLedger.isPostBlocked).
      ledger.setState(entry.txid, "rejected", {
        lastSentAt: now,
        keepInputsReserved: true,
        note: `conflict: inputs spent elsewhere ${c.competingTxs.join(",")}`.slice(0, 300),
      });
      return { kind: "conflict_foreign", detail: `${c.code} ${c.description}`.trim() };
    }
  }
}
