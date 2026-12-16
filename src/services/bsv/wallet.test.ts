/**
 * Server wallet broadcast outcomes (Phase 0 hotfix — DECISIONS.md "Server wallet
 * adopts the send ledger (Batch C) + Phase 0 hotfix").
 *
 * Real @bsv/sdk keys/txs; ARC (broadcast seam) and WhatsOnChain (fetch) are
 * mocked. All keys are throwaway test keys generated per run.
 *
 * The invariant under test: once a signed tx has been handed to the broadcaster
 * it is NEVER rebuilt, whatever the answer; change is chained on only when the
 * network accepted the tx; the DOUBLE_SPEND self-heal (rebuild from fresh coins)
 * is gone.
 */

import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import { __resetWalletForTests, __walletStateForTests, buildAndBroadcast } from "./wallet";

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const KEY = PrivateKey.fromRandom();
const ADDR = KEY.toPublicKey().toAddress().toString();
const PAYEE = PrivateKey.fromRandom().toPublicKey().toAddress().toString();

let wocUtxos: Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
let txHex: Map<string, string>;
let competitorVin: Map<string, Array<{ txid: string; vout: number }>>;
let fetchUrls: string[];

function addFunding(sats: number): string {
  const t = new Transaction();
  t.addInput({
    sourceTXID: randomHex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never, // placeholder bytes; never validated
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: sats });
  const id = t.id("hex") as string;
  txHex.set(id, t.toHex());
  wocUtxos.push({ tx_hash: id, tx_pos: 0, value: sats, height: 100 });
  return id;
}

function installFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    fetchUrls.push(url);
    if (url.endsWith("/unspent")) return new Response(JSON.stringify(wocUtxos), { status: 200 });
    const hexMatch = url.match(/\/tx\/([0-9a-f]{64})\/hex$/);
    if (hexMatch) {
      const hex = txHex.get(hexMatch[1]);
      return hex ? new Response(hex, { status: 200 }) : new Response("nf", { status: 404 });
    }
    const txMatch = url.match(/\/tx\/([0-9a-f]{64})$/);
    if (txMatch) {
      const vin = competitorVin.get(txMatch[1]);
      return vin
        ? new Response(JSON.stringify({ vin }), { status: 200 })
        : new Response("nf", { status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

const OUTPUTS = () => [{ lockingScript: new P2PKH().lock(PAYEE), satoshis: 1_000 }];

const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };
const ALREADY_KNOWN = { status: "error", code: "257", description: "Transaction already known" };
const ORPHAN = {
  status: "error",
  code: "SEEN_IN_ORPHAN_MEMPOOL",
  description: "SEEN_IN_ORPHAN_MEMPOOL",
};
const ARC_500 = { status: "error", code: "500", description: "Internal Server Error" };
const ARC_404 = { status: "error", code: "404", description: "Not Found" };
const REJECT_461 = { status: "error", code: "461", description: "unlocking scripts invalid" };

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BSV_SERVER_WIF = KEY.toWif();
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  __resetWalletForTests();
  wocUtxos = [];
  txHex = new Map();
  competitorVin = new Map();
  fetchUrls = [];
  installFetch();
  broadcastTx.mockReset();
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe("buildAndBroadcast — classified outcomes, never rebuilt", () => {
  it("live → success; change registered for 0-conf chaining; inputs marked spent", async () => {
    const fund = addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(SUCCESS);

    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("success");
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    const st = __walletStateForTests();
    expect(st.pendingChange).toHaveLength(1);
    expect(st.pendingChange[0].tx_hash).toBe((r as { txid: string }).txid);
    expect(st.spent).toContain(`${fund}:0`);
    expect(st.reserved).toHaveLength(0);
  });

  it("already_known (257) → success, same as live", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(ALREADY_KNOWN);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("success");
    expect(__walletStateForTests().pendingChange).toHaveLength(1);
  });

  it("ORPHAN → broadcast_unresolved/held: one broadcast, no rebuild, no change, reservation released", async () => {
    const fund = addFunding(50_000); // largest coin → selected
    addFunding(10_000); // fresh coin a rebuild could have used
    broadcastTx.mockResolvedValue(ORPHAN);

    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("broadcast_unresolved");
    if (r.status !== "broadcast_unresolved") throw new Error("unreachable");
    expect(r.outcome).toBe("held");
    expect(r.txid).toMatch(/^[0-9a-f]{64}$/);
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    const st = __walletStateForTests();
    expect(st.pendingChange).toHaveLength(0);
    expect(st.reserved).toHaveLength(0);
    // A non-answer never blacklists the inputs (a false timeout must not strand a coin).
    expect(st.spent).not.toContain(`${fund}:0`);
  });

  it("5xx → broadcast_unresolved/indeterminate, no rebuild", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(ARC_500);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r).toMatchObject({ status: "broadcast_unresolved", outcome: "indeterminate" });
    expect(broadcastTx).toHaveBeenCalledTimes(1);
  });

  it("generic 4xx (404) → indeterminate, not a definitive failure", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(ARC_404);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r).toMatchObject({ status: "broadcast_unresolved", outcome: "indeterminate" });
  });

  it("thrown broadcast (network error) → indeterminate, no rebuild", async () => {
    addFunding(10_000);
    broadcastTx.mockRejectedValue(new Error("fetch failed"));
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r).toMatchObject({ status: "broadcast_unresolved", outcome: "indeterminate" });
    expect(broadcastTx).toHaveBeenCalledTimes(1);
  });

  it("DOUBLE_SPEND with competingTxs → conflict; the self-heal is GONE (no rebuild)", async () => {
    const fund = addFunding(50_000); // largest coin → selected
    addFunding(10_000); // fresh coin the old self-heal would have rebuilt from
    const competitor = randomHex32();
    competitorVin.set(competitor, [{ txid: fund, vout: 0 }]);
    broadcastTx.mockResolvedValue({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [competitor] },
    });

    const r = await buildAndBroadcast(OUTPUTS());
    expect(r).toMatchObject({
      status: "broadcast_unresolved",
      outcome: "conflict",
      competingTxs: [competitor],
    });
    // Exactly ONE broadcast — the old code rebuilt from fresh coins up to 3 times.
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    const st = __walletStateForTests();
    expect(st.pendingChange).toHaveLength(0);
    // Our input the competitor spends is blacklisted (stale WoC can't re-offer it).
    expect(st.spent).toContain(`${fund}:0`);
  });

  it("conflict without a known competitor (466) → no blacklist on a guess", async () => {
    const fund = addFunding(10_000);
    broadcastTx.mockResolvedValue({ status: "error", code: "466", description: "conflict" });
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r).toMatchObject({ status: "broadcast_unresolved", outcome: "conflict" });
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    expect(__walletStateForTests().spent).not.toContain(`${fund}:0`);
  });

  it("definitive rejection (461) → broadcast_failed, inputs free, no rebuild", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(REJECT_461);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("broadcast_failed");
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    const st = __walletStateForTests();
    expect(st.reserved).toHaveLength(0);
    expect(st.pendingChange).toHaveLength(0);
  });

  it("source-tx fetch failure → build_failed and NOTHING is broadcast", async () => {
    const id = addFunding(10_000);
    txHex.delete(id);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("build_failed");
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(__walletStateForTests().reserved).toHaveLength(0);
  });

  it("an unresolved tx's 0-conf change input is not chained on again", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    const first = await buildAndBroadcast(OUTPUTS());
    expect(first.status).toBe("success");
    const change = __walletStateForTests().pendingChange[0];
    expect(change).toBeDefined();

    // Second spend chains on the change, then comes back held.
    broadcastTx.mockResolvedValueOnce(ORPHAN);
    const second = await buildAndBroadcast(OUTPUTS());
    expect(second.status).toBe("broadcast_unresolved");
    const usedChange = (broadcastTx.mock.calls[1][0] as Transaction).inputs.some(
      (i) => i.sourceTransaction?.id("hex") === change.tx_hash
    );
    expect(usedChange).toBe(true);
    // The held tx may land → its input (the change) must not be re-offered from cache.
    expect(__walletStateForTests().pendingChange).toHaveLength(0);
  });

  it("insufficient funds → insufficient_funds, nothing broadcast", async () => {
    addFunding(600);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("insufficient_funds");
    expect(broadcastTx).not.toHaveBeenCalled();
  });

  it("kill-switch → spend_disabled, nothing fetched or broadcast", async () => {
    process.env.BSV_WALLET_SPEND_DISABLED = "true";
    addFunding(10_000);
    const r = await buildAndBroadcast(OUTPUTS());
    expect(r.status).toBe("spend_disabled");
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(fetchUrls).toHaveLength(0);
  });
});
