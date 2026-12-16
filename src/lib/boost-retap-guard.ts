/**
 * Retap guard for free boosts that came back indeterminate (DECISIONS "Server
 * wallet adopts the send ledger (Batch C) + Phase 0 hotfix", decision 4: a slow
 * free boost shows "Boost sent — confirming…", and a retap consumes no grant).
 *
 * When a server-funded boost's broadcast is unresolved (held / timeout /
 * conflict) the payment MAY be on-chain. Until Batch C's ledger can resolve it,
 * a retap of the same post by the same booster must not start a NEW free boost
 * (new grant, new IP-bucket slot, new budget charge, a second server payment).
 * `bootPost` records `(verified booster, postId)` here on an indeterminate
 * result and, while the entry is live, answers a retap with the same
 * "confirming" result without touching grants, caps, budget, or the wallet.
 *
 * Batch C: the DURABLE check is now the server send ledger (`bootPost` asks it
 * for an unresolved free_boot of this post by this booster, and `executeBoot`
 * repeats that check inside the ledger-insert transaction). This map is kept
 * as a same-process backup and is cleared by the server resolver once the
 * ledger has settled the boost (`clearBoostConfirming`).
 *
 * In-memory, single process (same scope as rate-limit.ts / boot-auth.ts): a
 * restart forgets the map — the ledger check still holds across restarts.
 * Bounded: expired entries are pruned on every write and, if the map is still
 * full, the oldest entry is evicted (Map keeps insertion order).
 */

import { processGlobal } from "./process-global";

export const RETAP_GUARD_TTL_MS = 60 * 60 * 1000; // 60 minutes
export const RETAP_GUARD_MAX_ENTRIES = 10_000;

// `${booster}:${postId}` → recorded-at (ms). Process-wide (lib/process-global.ts):
// bootPost (action layer) marks it, and the resolver clears it from BOTH the
// action and the route layer, which load separate module copies in production.
const pending = processGlobal("retapGuard", () => new Map<string, number>());

function keyFor(booster: string, postId: number): string {
  return `${booster}:${postId}`;
}

function prune(now: number): void {
  for (const [k, at] of pending) if (now - at >= RETAP_GUARD_TTL_MS) pending.delete(k);
}

/** Remember that this booster's free boost of this post is unresolved. */
export function markBoostConfirming(
  booster: string,
  postId: number,
  now: number = Date.now()
): void {
  prune(now);
  const key = keyFor(booster, postId);
  pending.delete(key); // re-insert so a refreshed entry is the newest
  while (pending.size >= RETAP_GUARD_MAX_ENTRIES) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
  pending.set(key, now);
}

/** True while an unresolved free boost of this post by this booster is live. */
export function isBoostConfirming(
  booster: string,
  postId: number,
  now: number = Date.now()
): boolean {
  const key = keyFor(booster, postId);
  const at = pending.get(key);
  if (at === undefined) return false;
  if (now - at >= RETAP_GUARD_TTL_MS) {
    pending.delete(key);
    return false;
  }
  return true;
}

/** The server resolver settled this boost (recorded / rejected / released) — forget it. */
export function clearBoostConfirming(booster: string, postId: number): void {
  pending.delete(keyFor(booster, postId));
}

/** Test seam. */
export function __resetRetapGuardForTests(): void {
  pending.clear();
}

/** Test seam: current entry count. */
export function __retapGuardSizeForTests(): number {
  return pending.size;
}
