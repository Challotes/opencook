/**
 * Output builder for a server-funded (free) boot split.
 * Single transaction: server wallet → all contributors + platform + OP_RETURN.
 *
 * PURE: builds the outputs (including the OP_RETURN audit record with its
 * `ts`) and the exact payout rows to record, ONCE. The send itself is
 * `sendPayment` (wallet.ts), which never rebuilds after a broadcast; there is
 * no retry here any more (Batch C — a held / timed-out payment is re-sent
 * byte-identically by the server resolver, a pre-broadcast failure returns
 * without consuming the grant).
 */

import type { LockingScript } from "@bsv/sdk";
import { OP, P2PKH, Script } from "@bsv/sdk";
import { bootAuditPayload } from "@/lib/boot-audit";
import { FAIRNESS_CONFIG } from "./config";
import type { SplitResult } from "./split";

/** One `payouts` row, fixed at build time (the recorder never recomputes a split). */
export interface PayoutRow {
  recipient_pubkey: string;
  recipient_address: string;
  amount_sats: number;
  payout_type: "platform" | "boost_bonus" | "pool_share";
}

export interface SplitOutputs {
  outputs: Array<{ lockingScript: LockingScript; satoshis: number }>;
  payouts: PayoutRow[];
}

/**
 * @param booterAddress  Address that performed the boot — recorded in the
 *   on-chain audit record (this is a server-funded boot, so the tx inputs are
 *   the server wallet's; without this the booter would not appear on-chain).
 * @param postCid  Chain-reproducible id of the boosted post (see lib/content-id.ts).
 *   Echoed into the boot audit record as `post_cid`. Omitted when the post has no cid.
 */
export function buildSplitOutputs(
  split: SplitResult,
  postId: number,
  booterAddress: string,
  postCid?: string
): SplitOutputs {
  const p2pkh = new P2PKH();

  // Collect all payment outputs (deduplicate by address)
  const outputsByAddress = new Map<string, number>();
  const add = (address: string, sats: number) =>
    outputsByAddress.set(address, (outputsByAddress.get(address) ?? 0) + sats);

  if (split.platform.sats > 0) add(split.platform.address, split.platform.sats);
  if (split.creatorBonus.sats > 0) add(split.creatorBonus.address, split.creatorBonus.sats);
  for (const r of split.pool) if (r.sats > 0) add(r.address, r.sats);

  const outputs: Array<{ lockingScript: LockingScript; satoshis: number }> = [];
  for (const [address, sats] of outputsByAddress) {
    if (sats > 0)
      outputs.push({ lockingScript: p2pkh.lock(address) as LockingScript, satoshis: sats });
  }

  // OP_RETURN audit trail (shared shape — see src/lib/boot-audit.ts)
  const auditPayload = bootAuditPayload({
    postId,
    booter: booterAddress,
    funded: "server",
    total: split.totalDistributed,
    recipients: outputsByAddress.size,
    formulaVersion: FAIRNESS_CONFIG.formulaVersion,
    postCid,
  });
  const opReturnScript = new Script();
  opReturnScript.writeOpCode(OP.OP_FALSE);
  opReturnScript.writeOpCode(OP.OP_RETURN);
  opReturnScript.writeBin(Array.from(new TextEncoder().encode(auditPayload)));
  outputs.push({ lockingScript: opReturnScript as LockingScript, satoshis: 0 });

  // The payouts audit rows — same rows the orchestrator always recorded.
  const payouts: PayoutRow[] = [];
  if (split.platform.sats > 0) {
    payouts.push({
      recipient_pubkey: "platform",
      recipient_address: split.platform.address,
      amount_sats: split.platform.sats,
      payout_type: "platform",
    });
  }
  if (split.creatorBonus.sats > 0) {
    payouts.push({
      recipient_pubkey: split.creatorBonus.pubkey,
      recipient_address: split.creatorBonus.address,
      amount_sats: split.creatorBonus.sats,
      payout_type: "boost_bonus",
    });
  }
  for (const r of split.pool) {
    if (r.sats > 0) {
      payouts.push({
        recipient_pubkey: r.pubkey,
        recipient_address: r.address,
        amount_sats: r.sats,
        payout_type: "pool_share",
      });
    }
  }
  return { outputs, payouts: mergePayoutRowsByAddress(payouts) };
}

const TYPE_PRECEDENCE: Record<PayoutRow["payout_type"], number> = {
  platform: 3,
  boost_bonus: 2,
  pool_share: 1,
};

/**
 * ONE payout row per address, sats summed: the outputs above are already one
 * per address, and `payouts` is UNIQUE(txid, recipient_address), so two rows
 * for one address made the recorder's insert throw (the boost was paid but
 * never recorded). The row keeps the highest-precedence type (platform >
 * boost_bonus > pool_share) and that row's recipient_pubkey, the same rule as
 * the paid-boost recorder (boot-confirm). Order of first appearance is kept.
 * Pure; also applied when recording, so payments signed before this existed
 * record too.
 */
export function mergePayoutRowsByAddress(rows: readonly PayoutRow[]): PayoutRow[] {
  const byAddress = new Map<string, PayoutRow>();
  for (const r of rows) {
    const prev = byAddress.get(r.recipient_address);
    if (!prev) {
      byAddress.set(r.recipient_address, { ...r });
      continue;
    }
    const keepPrev = TYPE_PRECEDENCE[prev.payout_type] >= TYPE_PRECEDENCE[r.payout_type];
    byAddress.set(r.recipient_address, {
      recipient_address: r.recipient_address,
      recipient_pubkey: keepPrev ? prev.recipient_pubkey : r.recipient_pubkey,
      payout_type: keepPrev ? prev.payout_type : r.payout_type,
      amount_sats: prev.amount_sats + r.amount_sats,
    });
  }
  return [...byAddress.values()];
}
