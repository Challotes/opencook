/**
 * Free (server-funded) boot workflow coordinator.
 * Validates → prices → scores → splits → signs + ledger (grant consumed in the
 * same txn) → broadcasts → records once live (inline, or later by the server
 * resolver). The Bootboard only updates once the payment is network-accepted.
 */

import type BetterSqlite3 from "better-sqlite3";
import { isUnresolved } from "@/services/bsv/send-ledger";
import { serverLedgerFor } from "@/services/bsv/server-ledger";
import {
  getBalance,
  getServerAddress,
  isServerSpendDisabled,
  SERVER_FEE_BUFFER_SATS,
  sendPayment,
} from "@/services/bsv/wallet";
import { buildSplitOutputs, mergePayoutRowsByAddress, type PayoutRow } from "./boot-payment";
import { FAIRNESS_CONFIG } from "./config";
import { getBootPrice, getBootPriceForUser } from "./pricing";
import { calculateSplit } from "./split";
import { calculateWeights } from "./weights";

export interface BootResult {
  success: boolean;
  txid?: string;
  price: number;
  recipients: number;
  error?: string;
  isFree: boolean;
  // The payment is signed and in the send ledger but not yet accepted (held /
  // timeout / unknown answer / following our own earlier payment). NOT a
  // failure: the server resolver re-sends the SAME tx and records it once live.
  // The grant is consumed (no refund); the caller MUST NOT rebuild. `txid` names
  // the ledger payment.
  indeterminate?: boolean;
  // With `indeterminate`: a concurrent request already owned this boost (H3) —
  // no new payment was made and no grant consumed by THIS call.
  alreadyConfirming?: boolean;
}

// Build B: proactive low-balance alert. Greppable console warning when the server
// wallet drops below the alert threshold — fires BEFORE the wallet is empty so the
// operator has runway to top up. Alert-only (never blocks a boot). Debounced to
// avoid spamming on a burst. Real alerting (webhook/email) is a Phase 5 follow-up.
let _lastLowBalanceAlertAt = 0;
function maybeAlertLowBalance(spendableSats: number): void {
  if (spendableSats >= FAIRNESS_CONFIG.serverLowBalanceAlertSats) return;
  const now = Date.now();
  if (now - _lastLowBalanceAlertAt < 5 * 60_000) return; // debounce: once per 5 min
  _lastLowBalanceAlertAt = now;
  console.warn(
    `[OpenCook ALERT] Server wallet low: ${spendableSats} sats spendable (< ${FAIRNESS_CONFIG.serverLowBalanceAlertSats}). Free boots route to paid once a boot can't be covered. Top up the BSV_SERVER_WIF address.`
  );
}

/**
 * Execute a full boot: validate, price, score, split, broadcast, record.
 *
 * @param booterAddress  Stable identifier for the booter (BSV address) — used for boot_grants tracking
 * @param booterName    Human-readable name (e.g. anon_x4f2) — stored in bootboard for display
 */
export async function executeBoot(
  db: BetterSqlite3.Database,
  postId: number,
  booterAddress: string,
  booterName: string
): Promise<BootResult> {
  // 1. Validate the post exists and is boostable (has pubkey)
  const post = db
    .prepare("SELECT id, pubkey, author_name, content_id FROM posts WHERE id = ?")
    .get(postId) as
    | { id: number; pubkey: string | null; author_name: string; content_id: string | null }
    | undefined;

  if (!post)
    return { success: false, price: 0, recipients: 0, error: "Post not found", isFree: false };
  if (!post.pubkey)
    return {
      success: false,
      price: 0,
      recipients: 0,
      error: "Post is unsigned — cannot be booted",
      isFree: false,
    };

  // 2. Server wallet must be configured — it is the payout source.
  const platformAddress = getServerAddress();

  // 3. Get dynamic price and check free boot eligibility
  const { price, isFree } = getBootPriceForUser(db, booterAddress);
  // Free boots pay the floor (1,000 sats), not the dynamic price.
  // Bounds per-user server subsidy at ~15,690 sats regardless of platform scale.
  // See DECISIONS.md "Free boots pay floor only (settled 2026-04-09)".
  const actualPrice = isFree ? FAIRNESS_CONFIG.bootPriceFloor : price;

  // Finding 4 (deep audit 2026-06-15): refuse when the server wallet is
  // unconfigured. Mirrors the 503 in boot-shares/boot-confirm — with no
  // platformAddress there is no payout destination, so a "boot" here would burn
  // a free-boot grant and record a phantom bootboard row while paying NO ONE
  // (the Step-8 consume below is NOT gated on platformAddress). Refuse BEFORE the
  // consume so nothing is spent and no phantom boot is recorded.
  if (!platformAddress) {
    return {
      success: false,
      price: actualPrice,
      recipients: 0,
      error: "SERVER_WALLET_UNCONFIGURED",
      isFree,
    };
  }

  // 4. Calculate contribution weights
  const weights = calculateWeights(db);

  // 5. Derive boosted post creator's address from their pubkey
  let creatorAddress: string;
  try {
    const { PublicKey } = await import("@bsv/sdk");
    creatorAddress = PublicKey.fromString(post.pubkey).toAddress().toString();
  } catch {
    return {
      success: false,
      price: actualPrice,
      recipients: 0,
      error: "Invalid creator pubkey",
      isFree,
    };
  }

  // Only a FREE boost is server-funded. bootPost calls this only when the
  // grant read said free; if it is no longer free here (exhausted by a
  // concurrent boost), route to PAID — never let the server wallet pay a
  // non-free boost (before Batch C this path paid the dynamic price from the
  // server wallet with no grant).
  if (!isFree) {
    return {
      success: false,
      price: getBootPrice(db),
      recipients: 0,
      error: "FREE_GRANT_EXHAUSTED",
      isFree: false,
    };
  }

  // Build C: kill-switch. Route free boots to PAID BEFORE anything is built or
  // consumed (tripping the switch never strands a grant). Fail-closed.
  if (isServerSpendDisabled()) {
    console.warn(
      `OpenCook: server spending DISABLED — routing free boot for post ${postId} to paid`
    );
    return {
      success: false,
      price: getBootPrice(db),
      recipients: 0,
      error: "SERVER_SPEND_DISABLED",
      isFree: false,
    };
  }

  // Build B: pre-consume balance precheck on the SAME spendable view the send
  // path selects from (confirmed coins + own live change). Fails toward PAID.
  const spendable = await getBalance();
  maybeAlertLowBalance(spendable);
  if (spendable < actualPrice + SERVER_FEE_BUFFER_SATS) {
    console.warn(
      `OpenCook: server wallet can't cover free boot for post ${postId} (${spendable} < ${actualPrice + SERVER_FEE_BUFFER_SATS} sats) — routing to paid`
    );
    return {
      success: false,
      price: getBootPrice(db),
      recipients: 0,
      error: "SERVER_WALLET_LOW",
      isFree: false,
    };
  }

  // Split + outputs, built ONCE (the audit record's `ts` is fixed here). The
  // exact payout rows are stored with the ledger entry; the recorder never
  // recomputes a split.
  const split = calculateSplit(actualPrice, post.pubkey, creatorAddress, platformAddress, weights);
  const { outputs, payouts } = buildSplitOutputs(
    split,
    postId,
    booterAddress,
    post.content_id ?? undefined
  );
  const meta: FreeBootMeta = {
    booterName,
    price: actualPrice,
    recipients: split.recipientCount,
    payouts,
  };

  const ledger = serverLedgerFor(db);
  // Step 8 + Batch C decision 3: the grant is consumed INSIDE the IMMEDIATE
  // transaction that inserts the signed payment into the send ledger — after
  // the tx is built and signed, before anything is broadcast. So every consumed
  // grant has a durable signed payment the resolver will finish, and a build
  // failure (dry wallet, source tx unavailable) never burns a grant. No refund
  // later (owner decision, 2026-12-16).
  const result = await sendPayment({
    outputs,
    kind: "free_boot",
    postId,
    actor: booterAddress,
    meta: JSON.stringify(meta),
    ledger,
    commit: () => {
      // H3: the in-flight check, repeated INSIDE the insert transaction (bootPost
      // checks first, but two concurrent calls can both pass that check).
      const inflight = ledger.core
        .all()
        .find(
          (e) =>
            e.kind === "free_boot" &&
            e.postId === postId &&
            e.actor === booterAddress &&
            isUnresolved(e)
        );
      if (inflight) return { ok: false, reason: "inflight", txid: inflight.txid };
      return consumeFreeGrant(db, booterAddress)
        ? { ok: true }
        : { ok: false, reason: "grant_exhausted" };
    },
  });

  switch (result.status) {
    case "live": {
      try {
        recordFreeBoot(db, result.txid, ledger);
      } catch (e) {
        // Paid but not recorded yet: the entry stays live; the resolver retries.
        console.error(`OpenCook: free boost ${result.txid} live but not recorded yet`, e);
      }
      return {
        success: true,
        txid: result.txid,
        price: actualPrice,
        recipients: split.recipientCount,
        isFree: true,
      };
    }
    case "pending":
      // Signed, in the ledger, not yet accepted (held / timeout / following our
      // own earlier payment). NOT a failure and NEVER retried by rebuilding: the
      // resolver re-sends the same bytes and records it once live.
      return {
        success: false,
        txid: result.txid,
        price: actualPrice,
        recipients: 0,
        error: "Boost submitted but not yet confirmed",
        isFree: true,
        indeterminate: true,
      };
    case "rejected":
      // Final: this payment can never land. The grant stays consumed (no refund,
      // owner decision). A later tap is a NEW payment, which passes every gate
      // (grant, per-IP cap, daily ceiling) again.
      console.error(`OpenCook: free boost for post ${postId} rejected: ${result.detail}`);
      return {
        success: false,
        price: actualPrice,
        recipients: 0,
        error: `Broadcast failed: ${result.detail}`,
        isFree: true,
      };
    case "not_sent": {
      if (result.reason === "commit_refused" && result.detail === "inflight") {
        // A concurrent request already owns this boost (H3) — answer like a retap.
        return {
          success: false,
          txid: result.txid,
          price: actualPrice,
          recipients: 0,
          error: "Boost submitted but not yet confirmed",
          isFree: true,
          indeterminate: true,
          alreadyConfirming: true,
        };
      }
      if (result.reason === "commit_refused") {
        // The grant was exhausted concurrently → PAID (no grant consumed).
        return {
          success: false,
          price: getBootPrice(db),
          recipients: 0,
          error: "FREE_GRANT_EXHAUSTED",
          isFree: false,
        };
      }
      if (result.reason === "insufficient_funds" || result.reason === "spend_disabled") {
        return {
          success: false,
          price: getBootPrice(db),
          recipients: 0,
          error: result.reason === "spend_disabled" ? "SERVER_SPEND_DISABLED" : "SERVER_WALLET_LOW",
          isFree: false,
        };
      }
      // Nothing signed was kept and no grant consumed: a retry is safe.
      return {
        success: false,
        price: actualPrice,
        recipients: 0,
        error: `Boost not sent: ${result.reason}${result.detail ? ` ${result.detail}` : ""}`,
        isFree: true,
      };
    }
  }
}

/** Atomic check-and-increment of the per-identity free grant (caller holds a txn). */
function consumeFreeGrant(db: BetterSqlite3.Database, booterAddress: string): boolean {
  const row = db
    .prepare("SELECT free_boots_used FROM boot_grants WHERE pubkey = ?")
    .get(booterAddress) as { free_boots_used: number } | undefined;
  const used = row?.free_boots_used ?? 0;
  if (used >= FAIRNESS_CONFIG.freeBootsPerUser) return false;
  if (row) {
    db.prepare("UPDATE boot_grants SET free_boots_used = free_boots_used + 1 WHERE pubkey = ?").run(
      booterAddress
    );
  } else {
    db.prepare(
      "INSERT INTO boot_grants (pubkey, free_boots_used, total_boots) VALUES (?, 1, 0)"
    ).run(booterAddress);
  }
  return true;
}

/** Stored with a free_boot ledger entry at build time. */
export interface FreeBootMeta {
  booterName: string;
  price: number;
  recipients: number;
  payouts: PayoutRow[];
}

/** ms epoch → SQLite `datetime('now')` text (UTC 'YYYY-MM-DD HH:MM:SS'). */
function sqliteTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Record a LIVE free boost: bootboard row, total_boots, payouts — and mark the
 * ledger entry confirmed — in ONE IMMEDIATE transaction (the ledger and the
 * business rows share the database, so "recorded" and "confirmed" commit
 * together). ONE implementation for the inline path and the server resolver.
 * Idempotent: a no-op unless the entry is `live`; payouts already present for
 * this txid are not inserted twice.
 *
 * H4: the boost is dated by its ledger entry's `created_at` (when it was
 * signed). If a NEWER boost already took the Bootboard (a late-recorded held
 * boost), this one is inserted as an already-closed history row and never
 * displaces the newer holder.
 *
 * @returns true if this call recorded (or completed) it.
 */
export function recordFreeBoot(
  db: BetterSqlite3.Database,
  txid: string,
  ledger = serverLedgerFor(db)
): boolean {
  return ledger.tx(() => {
    const e = ledger.core.get(txid);
    if (!e || e.kind !== "free_boot" || e.state !== "live" || e.postId === undefined || !e.actor) {
      return false;
    }
    let meta: FreeBootMeta;
    try {
      meta = JSON.parse(e.meta ?? "") as FreeBootMeta;
      if (!Array.isArray(meta.payouts)) throw new Error("no payouts");
    } catch {
      // Deterministic: can never be recorded. Finalise loudly (coins stay reserved).
      console.error(
        `[OpenCook ALERT] free boost ${txid} is live but its stored meta is unreadable — marked unrecorded`
      );
      ledger.core.setState(txid, "confirmed", {
        unrecorded: true,
        lastSentAt: Date.now(),
        note: "meta unreadable",
      });
      return false;
    }

    const already = db.prepare("SELECT 1 FROM payouts WHERE txid = ? LIMIT 1").get(txid);
    if (!already) {
      const at = sqliteTime(e.createdAt);
      const newer = db
        .prepare("SELECT MIN(booted_at) AS t FROM bootboard WHERE booted_at > ?")
        .get(at) as { t: string | null };
      let bootEventId: number;
      if (newer.t) {
        // H4: superseded while it was confirming → history only.
        bootEventId = db
          .prepare(
            `INSERT INTO bootboard (post_id, boosted_by, boosted_by_name, is_free, booted_at, held_until)
             VALUES (?, ?, ?, 1, ?, ?)`
          )
          .run(e.postId, e.actor, meta.booterName, at, newer.t).lastInsertRowid as number;
      } else {
        db.prepare("UPDATE bootboard SET held_until = ? WHERE held_until IS NULL").run(at);
        bootEventId = db
          .prepare(
            `INSERT INTO bootboard (post_id, boosted_by, boosted_by_name, is_free, booted_at)
             VALUES (?, ?, ?, 1, ?)`
          )
          .run(e.postId, e.actor, meta.booterName, at).lastInsertRowid as number;
      }

      // total_boots counts every delivered boot (free_boots_used was consumed
      // when the payment was signed — not touched here).
      db.prepare(
        `INSERT INTO boot_grants (pubkey, free_boots_used, total_boots) VALUES (?, 0, 1)
         ON CONFLICT(pubkey) DO UPDATE SET total_boots = total_boots + 1`
      ).run(e.actor);

      const ins = db.prepare(
        "INSERT INTO payouts (boot_event_id, recipient_pubkey, recipient_address, amount_sats, payout_type, txid) VALUES (?, ?, ?, ?, ?, ?)"
      );
      // One row per address (UNIQUE(txid, recipient_address)); also repairs a
      // payment signed before buildSplitOutputs merged its rows.
      for (const p of mergePayoutRowsByAddress(meta.payouts)) {
        ins.run(
          bootEventId,
          p.recipient_pubkey,
          p.recipient_address,
          p.amount_sats,
          p.payout_type,
          txid
        );
      }
    }
    ledger.core.setState(txid, "confirmed");
    return true;
  });
}
