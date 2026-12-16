/**
 * Browser wiring of the shared send rules after the C0 move (audit item 5):
 * both kind branches (boot → live, consolidation → confirmed), the legacy
 * `_spent` save path still runs on an accepted send, and the browser timing
 * test seam still controls the in-place orphan re-sends.
 *
 * Real @bsv/sdk keys/txs (throwaway); ARC, fetch and localStorage are mocked.
 */

import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.has(k) ? (this.map.get(k) as string) : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const KEY = PrivateKey.fromRandom();
const WIF = KEY.toWif();
const ADDR = KEY.toPublicKey().toAddress().toString();
const PAYEE = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const SHARES = [{ address: PAYEE, sats: 2_000, type: "platform" }];
const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };
const ORPHAN = { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL", description: "orphan" };

let storage: MemStorage;
let woc: Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
let txHex: Map<string, string>;

function addFunding(sats: number): string {
  const t = new Transaction();
  t.addInput({
    sourceTXID: randomHex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never,
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: sats });
  const id = t.id("hex") as string;
  txHex.set(id, t.toHex());
  woc.push({ tx_hash: id, tx_pos: 0, value: sats, height: 0 });
  return id;
}

async function load() {
  vi.resetModules();
  const cb = await import("./client-boot");
  const sl = await import("./send-ledger");
  return { cb, sl };
}

beforeEach(() => {
  storage = new MemStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  woc = [];
  txHex = new Map();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/unspent")) return new Response(JSON.stringify(woc), { status: 200 });
    if (url.startsWith("/api/tx-hex")) {
      const id = new URL(url, "http://x").searchParams.get("txid") as string;
      const h = txHex.get(id);
      return h ? new Response(h, { status: 200 }) : new Response("nf", { status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  broadcastTx.mockReset();
});

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("client-boot after the send-flow move", () => {
  it("boot live → ledger `live` (needs recording) and its input is saved to the legacy spent set", async () => {
    const { cb, sl } = await load();
    cb.__setClientBootTimingForTests({ orphanRetryDelayMs: 0, orphanRetries: 1 });
    const fund = addFunding(20_000);
    broadcastTx.mockResolvedValue(SUCCESS);
    const r = await cb.clientSideBoot(WIF, ADDR, 1, SHARES, 2_000);
    expect(r.status).toBe("success");
    expect(sl.getSendLedger().get(r.txid as string)?.state).toBe("live");
    const spent = JSON.parse(storage.getItem("opencook_spent_utxos") ?? "[]") as string[];
    expect(spent).toContain(`${fund}:0`);
  });

  it("consolidation live → ledger `confirmed` (nothing to record)", async () => {
    const { cb, sl } = await load();
    addFunding(5_000);
    addFunding(6_000);
    broadcastTx.mockResolvedValue(SUCCESS);
    const r = await cb.consolidateUtxos(WIF, ADDR);
    expect(r.status).toBe("success");
    const e = sl.getSendLedger().get(r.txid as string);
    expect(e?.kind).toBe("consolidation");
    expect(e?.state).toBe("confirmed");
  });

  it("the timing seam still controls the in-place orphan re-sends of the SAME tx", async () => {
    const { cb, sl } = await load();
    cb.__setClientBootTimingForTests({ orphanRetryDelayMs: 0, orphanRetries: 2 });
    addFunding(20_000);
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await cb.clientSideBoot(WIF, ADDR, 1, SHARES, 2_000);
    expect(r.status).toBe("pending");
    expect(broadcastTx).toHaveBeenCalledTimes(3); // first send + 2 re-sends
    const ids = new Set(broadcastTx.mock.calls.map((c) => (c[0] as Transaction).id("hex")));
    expect(ids.size).toBe(1);
    const e = sl.getSendLedger().get(r.txid as string);
    expect(e?.state).toBe("held");
    expect(e?.hadNonAnswer).toBe(true);
  });
});
