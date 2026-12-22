/**
 * Broadcaster step 6b, server resolver: a provisional Broadcaster answer does
 * not stop the resend pass, and an unsettled Broadcaster payment 15+ minutes
 * old is made live only when WhatsOnChain shows exactly this txid in a block.
 * The provider is a stub injected through the selection (the env reader is
 * stubbed, since the real one re-applies env on every pass).
 */
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:";
});
const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));
vi.mock("./server-broadcast-config", () => ({ applyServerBroadcastConfig: vi.fn() }));
const { shadowAfterArcSuccess } = vi.hoisted(() => ({ shadowAfterArcSuccess: vi.fn() }));
vi.mock("./broadcaster-shadow", () => ({ shadowAfterArcSuccess }));

import type { ClassifiedBroadcast } from "@/lib/broadcast-outcome";
import { db } from "@/lib/db";
import { __resetProviderSelectionForTests, setProviderSelection } from "./broadcast-provider";
import { serverLedgerFor } from "./server-ledger";
import {
  __setResolverTimingForTests,
  isMinedOnWoc,
  resolveServerSends,
  wocMinedState,
} from "./server-resolver";
import { __setWocDepsForTests } from "./woc-fetch";

const KEY = PrivateKey.fromRandom();
const ADDR = KEY.toAddress();

async function signedTx(): Promise<Transaction> {
  const src = new Transaction();
  src.addInput({
    sourceTXID: crypto
      .getRandomValues(new Uint8Array(32))
      .reduce((s, b) => s + b.toString(16).padStart(2, "0"), ""),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never,
    sequence: 0xffffffff,
  });
  src.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: 10_000 });
  const tx = new Transaction();
  tx.addInput({
    sourceTransaction: src,
    sourceOutputIndex: 0,
    unlockingScriptTemplate: new P2PKH().unlock(KEY),
  });
  tx.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: 9_000 });
  await tx.sign();
  return tx;
}

async function heldPostLog(createdAt: number): Promise<string> {
  const tx = await signedTx();
  const txid = tx.id("hex") as string;
  const ledger = serverLedgerFor(db);
  ledger.tx(() =>
    ledger.core.add({
      txid,
      rawTx: tx.toHex(),
      ef: tx.toHexEF(),
      address: ADDR,
      inputs: [{ txid: tx.inputs[0].sourceTXID as string, vout: 0 }],
      kind: "post_log",
      postId: 999_999,
      createdAt,
      lastSentAt: createdAt,
      state: "held",
      hadNonAnswer: true,
    })
  );
  return txid;
}

const provisional: ClassifiedBroadcast = {
  outcome: "indeterminate",
  answered: false,
  provisional: true,
  provider: "broadcaster",
  competingTxs: [],
  code: "ACCEPTED_BY_NETWORK",
  description: "",
};
const unreachable: ClassifiedBroadcast = {
  outcome: "indeterminate",
  answered: false,
  provider: "broadcaster",
  competingTxs: [],
  code: "503",
  description: "",
};

let wocBody: unknown;
beforeEach(() => {
  db.exec("DELETE FROM server_sends");
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  __setResolverTimingForTests({
    resendTimeoutMs: 2_000,
    maxResendsPerPass: 3,
    passBudgetMs: 20_000,
  });
  wocBody = null;
  __setWocDepsForTests({
    sleep: async () => {},
    fetch: (async (url: string) =>
      url.includes("/tx/hash/") && wocBody
        ? new Response(JSON.stringify(wocBody), { status: 200 })
        : new Response("nf", { status: 404 })) as never,
  });
});
afterEach(() => {
  __resetProviderSelectionForTests();
  __setWocDepsForTests();
});

describe("resolver + Broadcaster (step 6b)", () => {
  it("a provisional answer does NOT stop the pass: every due entry gets its turn", async () => {
    const now = Date.now();
    await heldPostLog(now - 1_000);
    await heldPostLog(now - 500);
    const send = vi.fn(async () => provisional);
    setProviderSelection({ name: "broadcaster", send } as never, ["post_log"]);
    await resolveServerSends(db);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a non-provisional non-answer (unreachable) still stops the pass", async () => {
    const now = Date.now();
    await heldPostLog(now - 1_000);
    await heldPostLog(now - 500);
    const send = vi.fn(async () => unreachable);
    setProviderSelection({ name: "broadcaster", send } as never, ["post_log"]);
    await resolveServerSends(db);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("15+ min unsettled and WhatsOnChain shows THIS txid in a block → live", async () => {
    const txid = await heldPostLog(Date.now() - 16 * 60_000);
    wocBody = { txid, blockheight: 900_000, confirmations: 2 };
    setProviderSelection({ name: "broadcaster", send: vi.fn(async () => provisional) } as never, [
      "post_log",
    ]);
    await resolveServerSends(db);
    const state = serverLedgerFor(db).get(txid)?.state;
    expect(state === "live" || state === "confirmed").toBe(true);
  });

  it("WhatsOnChain listing a DIFFERENT txid never makes ours live", async () => {
    const txid = await heldPostLog(Date.now() - 16 * 60_000);
    wocBody = { txid: "cd".repeat(32), blockheight: 900_000, confirmations: 2 };
    setProviderSelection({ name: "broadcaster", send: vi.fn(async () => provisional) } as never, [
      "post_log",
    ]);
    await resolveServerSends(db);
    expect(serverLedgerFor(db).get(txid)?.state).toBe("held");
  });

  it("a sendOnce timeout (no provider label) on a Broadcaster kind still gets the WhatsOnChain check", async () => {
    __setResolverTimingForTests({ resendTimeoutMs: 50 });
    const txid = await heldPostLog(Date.now() - 16 * 60_000);
    wocBody = { txid, blockheight: 900_000, confirmations: 2 };
    setProviderSelection(
      { name: "broadcaster", send: vi.fn(() => new Promise(() => {})) } as never,
      ["post_log"]
    );
    await resolveServerSends(db);
    const state = serverLedgerFor(db).get(txid)?.state;
    expect(state === "live" || state === "confirmed").toBe(true);
  });

  it("a pass stops starting new resends once its time budget is used", async () => {
    __setResolverTimingForTests({ passBudgetMs: 30 });
    const now = Date.now();
    await heldPostLog(now - 1_000);
    await heldPostLog(now - 500);
    const send = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60));
      return provisional;
    });
    setProviderSelection({ name: "broadcaster", send } as never, ["post_log"]);
    await resolveServerSends(db);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("younger than 15 min → WhatsOnChain is not asked; stays held", async () => {
    const txid = await heldPostLog(Date.now() - 5 * 60_000);
    wocBody = { txid, blockheight: 900_000, confirmations: 2 };
    setProviderSelection({ name: "broadcaster", send: vi.fn(async () => provisional) } as never, [
      "post_log",
    ]);
    await resolveServerSends(db);
    expect(serverLedgerFor(db).get(txid)?.state).toBe("held");
  });

  it("shadow hook: an ARC resend that goes live is shadowed with the same tx; a Broadcaster answer never is", async () => {
    shadowAfterArcSuccess.mockClear();
    const txid = await heldPostLog(Date.now() - 1_000);
    broadcastTx.mockResolvedValueOnce({ status: "success", txid: "", message: "SEEN_ON_NETWORK" });
    await resolveServerSends(db); // no selection → ARC
    expect(shadowAfterArcSuccess).toHaveBeenCalledTimes(1);
    const [tx, kind, outcome] = shadowAfterArcSuccess.mock.calls[0];
    expect((tx as { id: (e: string) => string }).id("hex")).toBe(txid);
    expect(kind).toBe("post_log");
    expect(outcome).toBe("live");

    shadowAfterArcSuccess.mockClear();
    await heldPostLog(Date.now() - 1_000);
    setProviderSelection({ name: "broadcaster", send: vi.fn(async () => provisional) } as never, [
      "post_log",
    ]);
    await resolveServerSends(db);
    expect(shadowAfterArcSuccess).not.toHaveBeenCalled();
  });

  it("an ARC answer never triggers the WhatsOnChain check", async () => {
    const txid = await heldPostLog(Date.now() - 16 * 60_000);
    wocBody = { txid, blockheight: 900_000, confirmations: 2 };
    broadcastTx.mockResolvedValueOnce({ status: "error", code: "500", description: "x" });
    await resolveServerSends(db); // no selection → ARC
    expect(serverLedgerFor(db).get(txid)?.state).toBe("held");
  });
});

describe("isMinedOnWoc", () => {
  const txid = "ab".repeat(32);
  it("true only for the same txid with a block height and ≥1 confirmation", async () => {
    wocBody = { txid, blockheight: 900_000, confirmations: 1 };
    expect(await isMinedOnWoc(txid)).toBe(true);
    wocBody = { txid: "cd".repeat(32), blockheight: 900_000, confirmations: 1 };
    expect(await isMinedOnWoc(txid)).toBe(false);
    wocBody = { txid, blockheight: 0, confirmations: 0 };
    expect(await isMinedOnWoc(txid)).toBe(false);
    wocBody = { txid };
    expect(await isMinedOnWoc(txid)).toBe(false);
    wocBody = null; // 404
    expect(await isMinedOnWoc(txid)).toBe(false);
    expect(await isMinedOnWoc("not-a-txid")).toBe(false);
  });
});

describe("wocMinedState (three-state plus mempool)", () => {
  const txid = "ab".repeat(32);
  it("mined / mempool / not_mined / unknown", async () => {
    wocBody = { txid, blockheight: 900_000, confirmations: 1 };
    expect(await wocMinedState(txid)).toBe("mined");
    wocBody = { txid, blockheight: 0, confirmations: 0 };
    expect(await wocMinedState(txid)).toBe("mempool");
    wocBody = null; // 404
    expect(await wocMinedState(txid)).toBe("not_mined");
    wocBody = { txid: "cd".repeat(32), blockheight: 900_000, confirmations: 1 };
    expect(await wocMinedState(txid)).toBe("unknown");
    expect(await wocMinedState("not-a-txid")).toBe("unknown");
  });

  it("5xx after retries, a network error, or bad JSON → unknown", async () => {
    __setWocDepsForTests({
      sleep: async () => {},
      fetch: (async () => new Response("busy", { status: 503 })) as never,
    });
    expect(await wocMinedState(txid)).toBe("unknown");
    __setWocDepsForTests({
      sleep: async () => {},
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as never,
    });
    expect(await wocMinedState(txid)).toBe("unknown");
    __setWocDepsForTests({
      sleep: async () => {},
      fetch: (async () => new Response("{not json", { status: 200 })) as never,
    });
    expect(await wocMinedState(txid)).toBe("unknown");
  });
});
