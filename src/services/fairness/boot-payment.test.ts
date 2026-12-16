/**
 * buildSplitOutputs is PURE (Batch C): it builds the outputs + audit record
 * ONCE and the exact payout rows to record later. There is no retry/rebuild in
 * this module any more — a held payment is re-sent byte-identically by the
 * server resolver, never rebuilt here.
 */

import { PrivateKey, Utils } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import { buildSplitOutputs } from "./boot-payment";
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
