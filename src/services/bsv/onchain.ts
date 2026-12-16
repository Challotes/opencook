/**
 * On-chain post logging via OP_RETURN — ONE tx per post (Batch C, decision 1).
 *
 * The record (with its `ts`) is built once and sent through the server send
 * ledger: a held / timed-out / unknown send is re-sent byte-identically by the
 * server resolver, never rebuilt. A post gets a second tx only after its first
 * is definitively rejected, lost its coin to a foreign tx, or was released at
 * the 24h bound (the anchor sweep then builds a new one). Readers already
 * de-duplicate by `cid`, which is independent of `ts`.
 *
 *   sweep    owns posts that have NO payment yet;
 *   resolver owns payments that have not settled yet.
 */

import type { LockingScript } from "@bsv/sdk";
import { OP, Script } from "@bsv/sdk";
import type BetterSqlite3 from "better-sqlite3";
import { db as defaultDb } from "@/lib/db";
import { onchainRecord } from "@/lib/onchain-record";
import { postLogCostSats, recordDailySpend } from "@/lib/server-spend-budget";
import { isUnresolved } from "./send-ledger";
import { serverLedgerFor } from "./server-ledger";
import { type SendPaymentResult, sendPayment } from "./wallet";

type DB = BetterSqlite3.Database;

interface PostData {
  content: string;
  author: string;
  signature: string | null;
  pubkey: string | null;
  cid: string | null;
}

/**
 * Log a post on-chain. Never throws. Returns the send result:
 *   live      → `posts.tx_id` is set now (recordPostLog);
 *   pending   → the ledger owns the payment; the resolver records it later;
 *   rejected / not_sent → `tx_id` stays NULL for the anchor sweep.
 * The day's spend is counted ONCE, when a signed payment exists (live or
 * pending) — re-sends never count again (decision 7).
 */
export async function logPostOnChain(
  postId: number,
  postData: PostData,
  db: DB = defaultDb
): Promise<SendPaymentResult> {
  try {
    const payload = onchainRecord("post", {
      content: postData.content,
      author: postData.author,
      sig: postData.signature,
      pubkey: postData.pubkey,
      cid: postData.cid,
    });

    // OP_FALSE OP_RETURN (BSV standard — provably unspendable)
    const opReturnScript = new Script();
    opReturnScript.writeOpCode(OP.OP_FALSE);
    opReturnScript.writeOpCode(OP.OP_RETURN);
    opReturnScript.writeBin(Array.from(new TextEncoder().encode(payload)));

    const ledger = serverLedgerFor(db);
    const result = await sendPayment({
      outputs: [{ lockingScript: opReturnScript as LockingScript, satoshis: 0 }],
      kind: "post_log",
      postId,
      ledger,
      // Inside the ledger-insert transaction: the post still needs a payment
      // (not anchored, no unresolved post_log) — so the inline attempt and the
      // sweep can never both create one for the same post.
      commit: () => {
        const row = db.prepare("SELECT tx_id FROM posts WHERE id = ?").get(postId) as
          | { tx_id: string | null }
          | undefined;
        if (!row) return { ok: false, reason: "post_missing" };
        if (row.tx_id) return { ok: false, reason: "already_anchored" };
        const open = ledger.core
          .all()
          .find((e) => e.kind === "post_log" && e.postId === postId && isUnresolved(e));
        if (open) return { ok: false, reason: "inflight", txid: open.txid };
        return { ok: true };
      },
    });

    if (result.status === "live" || result.status === "pending") {
      recordDailySpend(postLogCostSats(postData.content));
    }
    if (result.status === "live") {
      try {
        recordPostLog(db, result.txid);
      } catch (e) {
        console.error(`OpenCook: post ${postId} anchored (${result.txid}) but not recorded yet`, e);
      }
    } else if (result.status !== "pending") {
      console.error(
        `OpenCook: on-chain logging for post ${postId} not done (${result.status}${
          result.status === "not_sent" ? ` ${result.reason}` : ""
        }) — left for the anchor sweep`
      );
    }
    return result;
  } catch (e) {
    console.error("OpenCook: on-chain logging failed", e);
    return { status: "not_sent", reason: "build_failed", detail: String(e) };
  }
}

/**
 * Record a LIVE post-log payment: `posts.tx_id` (only if still NULL) and the
 * ledger entry → confirmed, in ONE IMMEDIATE transaction. Idempotent; a no-op
 * unless the entry is live. Shared by the inline path and the resolver.
 */
export function recordPostLog(db: DB, txid: string, ledger = serverLedgerFor(db)): boolean {
  return ledger.tx(() => {
    const e = ledger.core.get(txid);
    if (!e || e.kind !== "post_log" || e.state !== "live" || e.postId === undefined) return false;
    db.prepare("UPDATE posts SET tx_id = ? WHERE id = ? AND tx_id IS NULL").run(txid, e.postId);
    ledger.core.setState(txid, "confirmed");
    return true;
  });
}
