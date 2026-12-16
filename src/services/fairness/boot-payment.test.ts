/**
 * boot-payment's 1s retry may only re-run a failure that happened BEFORE any
 * broadcast attempt (Phase 0 hotfix). After a broadcast of ANY outcome a
 * rebuild mints a new txid and the server could pay twice.
 */

import { PrivateKey } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BroadcastResult } from "@/services/bsv/wallet";

const { buildAndBroadcast } = vi.hoisted(() => ({ buildAndBroadcast: vi.fn() }));
vi.mock("@/services/bsv/wallet", () => ({ buildAndBroadcast }));

import { buildSplitTransaction } from "./boot-payment";
import type { SplitResult } from "./split";

const addr = () => PrivateKey.fromRandom().toPublicKey().toAddress().toString();

function split(): SplitResult {
  return {
    totalDistributed: 1_000,
    recipientCount: 2,
    platform: { address: addr(), sats: 200 },
    creatorBonus: { pubkey: "pk", address: addr(), sats: 150 },
    pool: [{ pubkey: "pk2", address: addr(), sats: 650 }],
  } as unknown as SplitResult;
}

const TXID = "a".repeat(64);

async function run(): Promise<BroadcastResult> {
  const p = buildSplitTransaction(split(), 1, addr());
  await vi.advanceTimersByTimeAsync(1_500);
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  buildAndBroadcast.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("buildSplitTransaction retry", () => {
  const terminal: Array<[string, BroadcastResult]> = [
    ["success", { status: "success", txid: TXID }],
    ["broadcast_timeout", { status: "broadcast_timeout", txid: TXID }],
    [
      "held",
      { status: "broadcast_unresolved", outcome: "held", txid: TXID, code: "", competingTxs: [] },
    ],
    [
      "indeterminate",
      {
        status: "broadcast_unresolved",
        outcome: "indeterminate",
        txid: TXID,
        code: "500",
        competingTxs: [],
      },
    ],
    [
      "conflict",
      {
        status: "broadcast_unresolved",
        outcome: "conflict",
        txid: TXID,
        code: "DOUBLE_SPEND_ATTEMPTED",
        competingTxs: ["b".repeat(64)],
      },
    ],
    ["definitive rejection", { status: "broadcast_failed", error: "461 invalid" }],
    ["spend_disabled", { status: "spend_disabled" }],
    ["no_wallet", { status: "no_wallet" }],
  ];

  for (const [name, result] of terminal) {
    it(`${name} → returned as-is, NO retry (no rebuild)`, async () => {
      buildAndBroadcast.mockResolvedValue(result);
      const r = await run();
      expect(r).toEqual(result);
      expect(buildAndBroadcast).toHaveBeenCalledTimes(1);
    });
  }

  it("build_failed (before broadcast) → retried once after 1s", async () => {
    buildAndBroadcast
      .mockResolvedValueOnce({ status: "build_failed", error: "source tx" })
      .mockResolvedValueOnce({ status: "success", txid: TXID });
    const r = await run();
    expect(r).toEqual({ status: "success", txid: TXID });
    expect(buildAndBroadcast).toHaveBeenCalledTimes(2);
  });

  it("insufficient_funds (UTXO race, before broadcast) → retried once", async () => {
    buildAndBroadcast.mockResolvedValue({ status: "insufficient_funds" });
    const r = await run();
    expect(r.status).toBe("insufficient_funds");
    expect(buildAndBroadcast).toHaveBeenCalledTimes(2);
  });

  it("a retry that then broadcasts unresolved is not retried again", async () => {
    buildAndBroadcast
      .mockResolvedValueOnce({ status: "build_failed", error: "x" })
      .mockResolvedValueOnce({
        status: "broadcast_unresolved",
        outcome: "held",
        txid: TXID,
        code: "",
        competingTxs: [],
      });
    const r = await run();
    expect(r.status).toBe("broadcast_unresolved");
    expect(buildAndBroadcast).toHaveBeenCalledTimes(2);
  });
});
