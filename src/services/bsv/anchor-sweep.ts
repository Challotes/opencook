/**
 * Durable on-chain anchoring sweep.
 *
 * Guarantees the locked invariant: every accepted post eventually carries a
 * `tx_id` (lands on-chain) — no off-chain orphans. The "queue" is simply posts
 * with `tx_id IS NULL`, which is durable across restarts because it lives in
 * SQLite. Rather than a dedicated timer/worker, the sweep is driven
 * opportunistically by ambient traffic (createPost + the feed poll): a live site
 * drains stragglers continuously; a dead site has nobody waiting on an anchor.
 * Single-flight + one broadcast per sweep, so it never contends beyond the
 * wallet mutex's natural serialization.
 *
 * Batch C (decision 1): the sweep owns posts that have NO payment yet; the
 * server resolver owns payments that have not settled yet. A post whose
 * post-log payment is pending / held / live in the send ledger is never swept
 * (its SAME tx is re-sent by the resolver); a post is rebuilt only after its
 * payment was definitively rejected, lost its coin to a foreign tx, or was
 * released at the 24h bound. Spend is counted once, inside logPostOnChain.
 */
import { db as defaultDb } from "@/lib/db";
import { processGlobal } from "@/lib/process-global";
import { logPostOnChain } from "./onchain";
import { serverLedgerFor } from "./server-ledger";

type DB = typeof defaultDb;

interface OrphanRow {
  id: number;
  content: string;
  author_name: string;
  signature: string | null;
  pubkey: string | null;
  content_id: string | null;
}

// Only sweep posts old enough that their inline first attempt has finished.
// Since Batch C this is belt-and-braces: the inline send's ledger entry (and
// the commit check inside its insert transaction) already keeps the sweep from
// building a second payment for the same post.
const MIN_AGE_SECONDS = 90;
const BASE_BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 5 * 60_000;

// Process-wide (lib/process-global.ts): the sweep is fired from both the action
// layer (createPost/bootPost ticks) and the route layer (GET /api/posts), which
// load separate module copies in production — single-flight + backoff are
// meant to be one per process.
const _sweep = processGlobal("anchorSweep", () => ({
  inFlight: false,
  nextAttemptAt: new Map<number, number>(),
  attemptCount: new Map<number, number>(),
}));
// postId -> earliest retry ts (ms). In-memory: lost on restart, which just means
// an immediate retry after a deploy (desirable — a deploy may be the fix). No
// thundering herd: single-flight + one broadcast per sweep.
const { nextAttemptAt, attemptCount } = _sweep;

/**
 * Drain one straggler from the un-anchored queue. Fire-and-forget; never throws.
 * Safe to call on every request — single-flight makes concurrent calls no-ops.
 */
export async function sweepOrphans(db: DB = defaultDb): Promise<void> {
  if (_sweep.inFlight) return;
  _sweep.inFlight = true;
  try {
    serverLedgerFor(db); // ensures the server_sends table exists on this handle
    const rows = db
      .prepare(
        `SELECT id, content, author_name, signature, pubkey, content_id
         FROM posts p
         WHERE p.tx_id IS NULL AND p.created_at < datetime('now', ?)
           AND NOT EXISTS (SELECT 1 FROM server_sends s
                           WHERE s.kind = 'post_log' AND s.post_id = p.id
                             AND s.state IN ('pending','held','live'))
         ORDER BY p.id ASC
         LIMIT 20`
      )
      .all(`-${MIN_AGE_SECONDS} seconds`) as OrphanRow[];

    const now = Date.now();
    for (const row of rows) {
      if (now < (nextAttemptAt.get(row.id) ?? 0)) continue; // backoff not elapsed
      const result = await logPostOnChain(
        row.id,
        {
          content: row.content,
          author: row.author_name,
          signature: row.signature,
          pubkey: row.pubkey,
          // Re-anchor with the SAME cid already stored on the row — the OP_RETURN
          // stays chain-reproducible from (pubkey, content).
          cid: row.content_id,
        },
        db
      );
      if (result.status === "live" || result.status === "pending") {
        // A payment exists (recorded now, or owned by the ledger/resolver).
        nextAttemptAt.delete(row.id);
        attemptCount.delete(row.id);
      } else {
        // Not sent / rejected (dry wallet / kill-switch / ARC refused) — back off, never give up.
        const n = (attemptCount.get(row.id) ?? 0) + 1;
        attemptCount.set(row.id, n);
        nextAttemptAt.set(
          row.id,
          Date.now() + Math.min(BASE_BACKOFF_MS * 2 ** (n - 1), MAX_BACKOFF_MS)
        );
      }
      // One real broadcast per sweep — keep mutex contention minimal; the next
      // ambient tick takes the next orphan.
      break;
    }
  } catch (e) {
    console.error("OpenCook: orphan anchor sweep failed", e);
  } finally {
    _sweep.inFlight = false;
  }
}

/** Count of posts still awaiting an on-chain anchor (observability). */
export function pendingAnchorCount(db: DB = defaultDb): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM posts WHERE tx_id IS NULL").get() as {
    n: number;
  };
  return row.n;
}
