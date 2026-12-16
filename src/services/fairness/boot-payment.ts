/**
 * Multi-output BSV transaction builder for boot fee splits.
 * Single transaction: payer → all contributors + platform + OP_RETURN.
 */

import type { LockingScript } from "@bsv/sdk";
import { OP, P2PKH, Script } from "@bsv/sdk";
import { bootAuditPayload } from "@/lib/boot-audit";
import { type BroadcastResult, buildAndBroadcast } from "@/services/bsv/wallet";
import { FAIRNESS_CONFIG } from "./config";
import type { SplitResult } from "./split";

/**
 * Build and broadcast the split transaction for a boot.
 * Retries once after 1 second ONLY when the failure happened before broadcast
 * (UTXO race / build error) — never after a broadcast attempt of any outcome.
 *
 * @param booterAddress  Address that performed the boot — recorded in the
 *   on-chain audit record (this is a server-funded boot, so the tx inputs are
 *   the server wallet's; without this the booter would not appear on-chain).
 * @param postCid  Chain-reproducible id of the boosted post (see lib/content-id.ts).
 *   Echoed into the boot audit record as `post_cid` so the boost→post link is
 *   reconstructable from the chain alone. Omitted when the post has no cid.
 */
export async function buildSplitTransaction(
  split: SplitResult,
  postId: number,
  booterAddress: string,
  postCid?: string
): Promise<BroadcastResult> {
  const p2pkh = new P2PKH();

  // Collect all payment outputs (deduplicate by address)
  const outputsByAddress = new Map<string, number>();

  // Platform output
  if (split.platform.sats > 0) {
    outputsByAddress.set(
      split.platform.address,
      (outputsByAddress.get(split.platform.address) ?? 0) + split.platform.sats
    );
  }

  // Creator bonus (if not already merged into pool entry)
  if (split.creatorBonus.sats > 0) {
    outputsByAddress.set(
      split.creatorBonus.address,
      (outputsByAddress.get(split.creatorBonus.address) ?? 0) + split.creatorBonus.sats
    );
  }

  // Pool shares
  for (const recipient of split.pool) {
    if (recipient.sats > 0) {
      outputsByAddress.set(
        recipient.address,
        (outputsByAddress.get(recipient.address) ?? 0) + recipient.sats
      );
    }
  }

  // Build transaction outputs
  const outputs: Array<{ lockingScript: LockingScript; satoshis: number }> = [];

  for (const [address, sats] of outputsByAddress) {
    if (sats > 0) {
      outputs.push({
        lockingScript: p2pkh.lock(address) as LockingScript,
        satoshis: sats,
      });
    }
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

  outputs.push({
    lockingScript: opReturnScript as LockingScript,
    satoshis: 0,
  });

  const result = await buildAndBroadcast(outputs);

  // Retry ONLY a failure that happened before anything was handed to the
  // broadcaster (`insufficient_funds` from a UTXO race, `build_failed`: source-tx
  // fetch / fee / signing). Nothing was signed-and-sent, so a rebuild cannot pay
  // twice. Every outcome AFTER a broadcast attempt is final here — success,
  // timeout, held/indeterminate/conflict (`broadcast_unresolved`: the tx may be
  // live or become live, a rebuilt tx = a new txid = the server DOUBLE-PAYS) and
  // a definitive rejection (`broadcast_failed`). executeBoot treats them as
  // no-refund / no-rebuild (the grant was already consumed). See DECISIONS.md
  // "Server wallet adopts the send ledger (Batch C) + Phase 0 hotfix".
  if (result.status !== "insufficient_funds" && result.status !== "build_failed") return result;

  // Pre-broadcast failure — wait 1s and retry once with fresh UTXO state.
  // The mutex ensures the retry waits for any in-flight transaction to finish.
  console.warn(
    `OpenCook: boot split could not be built for post ${postId} (${result.status}), retrying in 1s...`
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return buildAndBroadcast(outputs);
}
