/**
 * buildSplitOutputs is PURE (Batch C): it builds the outputs + audit record
 * ONCE and the exact payout rows to record later. There is no retry/rebuild in
 * this module any more — a held payment is re-sent byte-identically by the
 * server resolver, never rebuilt here.
 */

import { PrivateKey, Utils } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import { buildSplitOutputs, mergePayoutRowsByAddress } from "./boot-payment";
import type { SplitResult } from "./split";

const addr = () => PrivateKey.fromRandom().toPublicKey().toAddress().toString();

function split(creatorInPool = false): SplitResult {
  const creator = addr();
  return {
    totalDistributed: 1_000,
    recipientCount: creatorInPool ? 2 : 3,
    platform: { pubkey: "platform", address: addr(), sats: 200, type: "platform" },
    creatorBonus: {
      pubkey: "pkc",
      address: creator,
      sats: creatorInPool ? 0 : 150,
      type: "boost_bonus",
    },
    pool: [{ pubkey: "pk2", address: addr(), sats: creatorInPool ? 800 : 650, type: "pool_share" }],
  } as unknown as SplitResult;
}

describe("payout rows: one per address", () => {
  it("creator also in the pool under the same address → ONE row, summed, typed boost_bonus", () => {
    const creator = addr();
    const s = {
      totalDistributed: 1_000,
      recipientCount: 2,
      platform: { pubkey: "platform", address: addr(), sats: 50, type: "platform" },
      creatorBonus: { pubkey: "pkc", address: creator, sats: 150, type: "boost_bonus" },
      pool: [
        { pubkey: "pkc-variant", address: creator, sats: 500, type: "pool_share" },
        { pubkey: "pk2", address: addr(), sats: 300, type: "pool_share" },
      ],
    } as unknown as SplitResult;
    const { outputs, payouts } = buildSplitOutputs(s, 1, addr());
    const forCreator = payouts.filter((p) => p.recipient_address === creator);
    expect(forCreator).toEqual([
      {
        recipient_pubkey: "pkc",
        recipient_address: creator,
        amount_sats: 650,
        payout_type: "boost_bonus",
      },
    ]);
    expect(new Set(payouts.map((p) => p.recipient_address)).size).toBe(payouts.length);
    // Rows still total what the outputs pay (OP_RETURN excluded).
    const paid = outputs.reduce((n, o) => n + o.satoshis, 0);
    expect(payouts.reduce((n, p) => n + p.amount_sats, 0)).toBe(paid);
  });

  it("mergePayoutRowsByAddress: precedence platform > boost_bonus > pool_share, order kept", () => {
    const rows = [
      { recipient_pubkey: "a", recipient_address: "X", amount_sats: 1, payout_type: "pool_share" },
      { recipient_pubkey: "b", recipient_address: "Y", amount_sats: 2, payout_type: "pool_share" },
      {
        recipient_pubkey: "platform",
        recipient_address: "X",
        amount_sats: 4,
        payout_type: "platform",
      },
      { recipient_pubkey: "c", recipient_address: "X", amount_sats: 8, payout_type: "boost_bonus" },
    ] as const;
    expect(mergePayoutRowsByAddress([...rows])).toEqual([
      {
        recipient_pubkey: "platform",
        recipient_address: "X",
        amount_sats: 13,
        payout_type: "platform",
      },
      { recipient_pubkey: "b", recipient_address: "Y", amount_sats: 2, payout_type: "pool_share" },
    ]);
    // Input not mutated.
    expect(rows[0].amount_sats).toBe(1);
  });
});

describe("buildSplitOutputs", () => {
  it("one output per address + the OP_RETURN audit record last; payout rows match", () => {
    const s = split();
    const booter = addr();
    const { outputs, payouts } = buildSplitOutputs(s, 7, booter, "c".repeat(64));
    expect(outputs).toHaveLength(4);
    expect(outputs.slice(0, 3).reduce((n, o) => n + o.satoshis, 0)).toBe(1_000);
    const opr = outputs[3];
    expect(opr.satoshis).toBe(0);
    const text = Utils.toUTF8(opr.lockingScript.chunks[2].data as number[]);
    const rec = JSON.parse(text);
    expect(rec).toMatchObject({ type: "boot_split", post_id: 7, booter, funded: "server" });
    expect(rec.post_cid).toBe("c".repeat(64));
    expect(payouts.map((p) => p.payout_type)).toEqual(["platform", "boost_bonus", "pool_share"]);
    expect(payouts.reduce((n, p) => n + p.amount_sats, 0)).toBe(1_000);
  });

  it("a zero creator bonus (merged into the pool) produces no row and no output", () => {
    const { outputs, payouts } = buildSplitOutputs(split(true), 1, addr());
    expect(outputs).toHaveLength(3);
    expect(payouts.map((p) => p.payout_type)).toEqual(["platform", "pool_share"]);
  });
});
