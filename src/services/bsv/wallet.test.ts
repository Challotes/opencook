/**
 * Server wallet on the send ledger (Batch C, step C2 — DECISIONS "Server wallet
 * adopts the send ledger (Batch C)").
 *
 * Real @bsv/sdk keys/txs; ARC (broadcast seam) and WhatsOnChain (fetch) are
 * mocked; the ledger is an in-memory SQLite database. All keys are throwaway
 * test keys generated per run.
 *
 * Invariants: a payment is in the ledger BEFORE it is broadcast; once handed to
 * the broadcaster it is NEVER rebuilt; its inputs stay reserved until it
 * resolves; change is chained on only once the network accepted the tx; foreign
 * coins are spendable only once confirmed.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:"; // never touch a real DB file
});
const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));
// The env reader is stubbed so a test can inject a provider selection directly
// (the real one re-applies env on every send — env is the source of truth).
vi.mock("./server-broadcast-config", () => ({ applyServerBroadcastConfig: vi.fn() }));
vi.mock("./broadcaster-shadow", () => ({ shadowAfterArcSuccess: vi.fn() }));

import { __resetArcStatusForTests, arcStatusSnapshot } from "@/lib/arc-status-stats";
import { __resetProviderSelectionForTests, setProviderSelection } from "./broadcast-provider";
import { shadowAfterArcSuccess } from "./broadcaster-shadow";
import { outpointKey } from "./send-ledger";
import { applyServerBroadcastConfig } from "./server-broadcast-config";
import { __setServerLedgerForTests, ServerLedger } from "./server-ledger";
import {
  __resetWalletForTests,
  __setWalletTimingForTests,
  getBalance,
  getWalletBalances,
  type SendPaymentRequest,
  sendPayment,
  walletHoldings,
} from "./wallet";
import { __setWocDepsForTests } from "./woc-fetch";

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const KEY = PrivateKey.fromRandom();
const ADDR = KEY.toPublicKey().toAddress().toString();
const PAYEE = PrivateKey.fromRandom().toPublicKey().toAddress().toString();

let woc: Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
let txHex: Map<string, string>;
let fetchUrls: string[];
let wocDown: boolean;
let onHexFetch: (() => void) | null;
/** Per-URL-kind queue of statuses to answer BEFORE the normal answer (e.g. [429]). */
let busy: { unspent: number[]; hex: number[] };
let ledger: ServerLedger;

function addFunding(sats: number, height = 100): string {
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
  woc.push({ tx_hash: id, tx_pos: 0, value: sats, height });
  return id;
}

function installFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    fetchUrls.push(url);
    if (url.endsWith("/unspent")) {
      const b = busy.unspent.shift();
      if (b !== undefined) return new Response("busy", { status: b });
      if (wocDown) return new Response("down", { status: 503 });
      return new Response(JSON.stringify(woc), { status: 200 });
    }
    const hexMatch = url.match(/\/tx\/([0-9a-f]{64})\/hex$/);
    if (hexMatch) {
      onHexFetch?.();
      const b = busy.hex.shift();
      if (b !== undefined) return new Response("busy", { status: b });
      const hex = txHex.get(hexMatch[1]);
      return hex ? new Response(hex, { status: 200 }) : new Response("nf", { status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

const OUTPUTS = () => [{ lockingScript: new P2PKH().lock(PAYEE), satoshis: 1_000 }];
const req = (over: Partial<SendPaymentRequest> = {}): SendPaymentRequest => ({
  outputs: OUTPUTS(),
  kind: "free_boot",
  postId: 1,
  actor: "1Booster",
  ledger,
  ...over,
});

const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };
const ALREADY_KNOWN = { status: "error", code: "257", description: "Transaction already known" };
const ORPHAN = {
  status: "error",
  code: "SEEN_IN_ORPHAN_MEMPOOL",
  description: "SEEN_IN_ORPHAN_MEMPOOL",
};
const ARC_500 = { status: "error", code: "500", description: "Internal Server Error" };
const REJECT_461 = { status: "error", code: "461", description: "unlocking scripts invalid" };

const savedEnv = { ...process.env };
const tmpFiles: string[] = [];
const openDbs: Database.Database[] = [];

beforeEach(() => {
  process.env.BSV_SERVER_WIF = KEY.toWif();
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  __resetWalletForTests();
  __setWalletTimingForTests({ orphanRetries: 1, orphanRetryDelayMs: 0, broadcastTimeoutMs: 200 });
  ledger = new ServerLedger(new Database(":memory:"));
  __setServerLedgerForTests(ledger);
  woc = [];
  txHex = new Map();
  fetchUrls = [];
  wocDown = false;
  onHexFetch = null;
  busy = { unspent: [], hex: [] };
  installFetch();
  __setWocDepsForTests({ sleep: async () => {} }); // no real backoff waits in tests
  broadcastTx.mockReset();
});

afterEach(() => {
  __setWocDepsForTests();
  process.env = { ...savedEnv };
  __setServerLedgerForTests(null);
  for (const d of openDbs.splice(0)) d.close();
  for (const p of tmpFiles.splice(0)) {
    for (const s of ["", "-wal", "-shm"]) fs.rmSync(p + s, { force: true });
  }
});

const sentTxids = () => new Set(broadcastTx.mock.calls.map((c) => (c[0] as Transaction).id("hex")));

describe("sendPayment — ledger before broadcast, never rebuilt", () => {
  it("live → status live; entry live; inputs reserved; change chainable", async () => {
    const fund = addFunding(10_000);
    broadcastTx.mockImplementationOnce(async (tx: Transaction) => {
      // The entry exists BEFORE the broadcast.
      expect(ledger.get(tx.id("hex") as string)?.state).toBe("pending");
      return SUCCESS;
    });
    const r = await sendPayment(req());
    expect(r.status).toBe("live");
    const txid = (r as { txid: string }).txid;
    const e = ledger.get(txid);
    expect(e?.state).toBe("live");
    expect(e?.actor).toBe("1Booster");
    expect(ledger.reservedOutpoints().has(`${fund}:0`)).toBe(true);
    expect(ledger.spendableChange(ADDR).map((c) => c.txid)).toEqual([txid]);
  });

  it("already_known (257) → live, same as live", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(ALREADY_KNOWN);
    expect((await sendPayment(req())).status).toBe("live");
  });

  it("ORPHAN → pending: the SAME tx re-sent in place, never rebuilt; inputs stay reserved", async () => {
    const fund = addFunding(50_000); // largest coin → selected
    addFunding(10_000); // fresh coin a rebuild could have used
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await sendPayment(req());
    expect(r.status).toBe("pending");
    expect(broadcastTx).toHaveBeenCalledTimes(2); // first send + 1 in-place resend
    expect(sentTxids().size).toBe(1);
    const e = ledger.get((r as { txid: string }).txid);
    expect(e?.state).toBe("held");
    expect(e?.hadNonAnswer).toBe(true);
    expect(ledger.all()).toHaveLength(1);
    expect(ledger.reservedOutpoints().has(`${fund}:0`)).toBe(true);
    expect(ledger.spendableChange(ADDR)).toHaveLength(0); // never chain on held change
  });

  it("5xx / thrown / timeout → pending (held), one tx each", async () => {
    addFunding(10_000);
    addFunding(11_000);
    addFunding(12_000);
    broadcastTx.mockResolvedValueOnce(ARC_500);
    expect((await sendPayment(req({ postId: 1 }))).status).toBe("pending");
    broadcastTx.mockRejectedValueOnce(new Error("fetch failed"));
    expect((await sendPayment(req({ postId: 2 }))).status).toBe("pending");
    broadcastTx.mockImplementationOnce(() => new Promise(() => {}));
    expect((await sendPayment(req({ postId: 3 }))).status).toBe("pending");
    expect(broadcastTx).toHaveBeenCalledTimes(3);
    expect(ledger.all().map((e) => e.state)).toEqual(["held", "held", "held"]);
  });

  it("foreign conflict → rejected, coin stays reserved, no rebuild; the next send uses another coin", async () => {
    const fund = addFunding(50_000);
    const other = addFunding(10_000);
    broadcastTx.mockResolvedValueOnce({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [randomHex32()] },
    });
    const r = await sendPayment(req());
    expect(r.status).toBe("rejected");
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    const e = ledger.get((r as { txid: string }).txid);
    expect(e?.keepInputsReserved).toBe(true);
    expect(ledger.reservedOutpoints().has(`${fund}:0`)).toBe(true);

    broadcastTx.mockResolvedValueOnce(SUCCESS);
    const next = await sendPayment(req({ postId: 2 }));
    expect(next.status).toBe("live");
    const used = (broadcastTx.mock.calls[1][0] as Transaction).inputs.map(
      (i) => `${i.sourceTransaction?.id("hex")}:${i.sourceOutputIndex}`
    );
    expect(used).toEqual([`${other}:0`]);
  });

  it("conflict with our OWN earlier payment for the same boost → follow it, no rebuild", async () => {
    const fund = addFunding(50_000);
    // An earlier, held entry for the same (kind, post, actor) spending another coin.
    const earlier = randomHex32();
    ledger.tx(() =>
      ledger.core.add({
        txid: earlier,
        rawTx: "00",
        address: ADDR,
        inputs: [{ txid: randomHex32(), vout: 0 }],
        kind: "free_boot",
        postId: 1,
        actor: "1Booster",
        state: "held",
      })
    );
    broadcastTx.mockResolvedValueOnce({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [earlier] },
    });
    const r = await sendPayment(req());
    expect(r).toMatchObject({ status: "pending", txid: earlier });
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    expect(ledger.get(earlier)?.state).toBe("live"); // revived → to be recorded (H1)
    expect(ledger.reservedOutpoints().has(`${fund}:0`)).toBe(false); // the dead dup's coin
  });

  it("definitive rejection (461) → rejected; its coin is selectable again", async () => {
    const fund = addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(REJECT_461);
    const r = await sendPayment(req());
    expect(r.status).toBe("rejected");
    expect(ledger.reservedOutpoints().has(`${fund}:0`)).toBe(false);
  });

  it("source-tx fetch failure → not_sent, nothing in the ledger, nothing broadcast", async () => {
    const id = addFunding(10_000);
    txHex.delete(id);
    const r = await sendPayment(req());
    expect(r).toMatchObject({ status: "not_sent", reason: "source_unavailable" });
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(ledger.all()).toHaveLength(0);
  });

  it("no Extended Format → not_sent, nothing stored, nothing broadcast, commit never run", async () => {
    addFunding(10_000);
    const commit = vi.fn(() => ({ ok: true as const }));
    const spy = vi.spyOn(Transaction.prototype, "toHexEF").mockImplementation(() => {
      throw new Error("missing source tx");
    });
    try {
      expect(await sendPayment(req({ commit }))).toMatchObject({
        status: "not_sent",
        reason: "build_failed",
        detail: "no Extended Format",
      });
      expect(ledger.all()).toHaveLength(0);
      expect(broadcastTx).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled(); // e.g. a free-boost grant is never consumed
    } finally {
      spy.mockRestore();
    }
  });

  it("every stored payment carries EF that round-trips to the same txid", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    const r = await sendPayment(req());
    const e = ledger.get((r as { txid: string }).txid);
    expect(e?.ef).toBeTruthy();
    expect(Transaction.fromHexEF(e?.ef as string).id("hex")).toBe(e?.txid);
  });

  it("insufficient funds → not_sent, nothing broadcast", async () => {
    addFunding(600);
    expect(await sendPayment(req())).toMatchObject({ reason: "insufficient_funds" });
    expect(broadcastTx).not.toHaveBeenCalled();
  });

  it("kill-switch → spend_disabled, nothing fetched or broadcast", async () => {
    process.env.BSV_WALLET_SPEND_DISABLED = "true";
    addFunding(10_000);
    expect(await sendPayment(req())).toMatchObject({ reason: "spend_disabled" });
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(fetchUrls).toHaveLength(0);
  });

  it("commit refused → nothing written (its own writes roll back), nothing broadcast", async () => {
    addFunding(10_000);
    ledger.db.exec("CREATE TABLE IF NOT EXISTS probe (n INTEGER)");
    const r = await sendPayment(
      req({
        commit: () => {
          ledger.db.prepare("INSERT INTO probe (n) VALUES (1)").run();
          return { ok: false, reason: "grant_exhausted" };
        },
      })
    );
    expect(r).toMatchObject({
      status: "not_sent",
      reason: "commit_refused",
      detail: "grant_exhausted",
    });
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(ledger.all()).toHaveLength(0);
    const probe = ledger.db.prepare("SELECT COUNT(*) AS c FROM probe").get() as { c: number };
    expect(probe.c).toBe(0);
  });
});

describe("coin selection from the ledger", () => {
  it("an unconfirmed foreign coin is never selected; once confirmed it is", async () => {
    const id = addFunding(10_000, 0); // e.g. a user's platform share, 0-conf
    expect(await sendPayment(req())).toMatchObject({ reason: "insufficient_funds" });
    expect(await getBalance()).toBe(0);
    woc[0].height = 900_000;
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    expect((await sendPayment(req())).status).toBe("live");
    expect(ledger.reservedOutpoints().has(`${id}:0`)).toBe(true);
  });

  it("own live change is chained at 0-conf (with its raw tx), never re-offered once used", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(SUCCESS);
    const first = (await sendPayment(req({ postId: 1 }))) as { txid: string };
    // WoC may already list the change as unconfirmed — it must not be double-counted.
    const change = ledger.get(first.txid)?.change;
    woc.push({
      tx_hash: first.txid,
      tx_pos: change?.vout ?? 0,
      value: change?.satoshis ?? 0,
      height: 0,
    });
    const second = (await sendPayment(req({ postId: 2 }))) as { txid: string };
    const tx2 = broadcastTx.mock.calls[1][0] as Transaction;
    expect(tx2.inputs.map((i) => i.sourceTransaction?.id("hex"))).toEqual([first.txid]);
    // The first entry's change is now reserved by the second → not offered again.
    expect(ledger.spendableChange(ADDR).map((c) => c.txid)).toEqual([second.txid]);
  });

  it("held change is NOT chained", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(ORPHAN);
    await sendPayment(req({ postId: 1 }));
    broadcastTx.mockClear();
    expect(await sendPayment(req({ postId: 2 }))).toMatchObject({ reason: "insufficient_funds" });
    expect(broadcastTx).not.toHaveBeenCalled();
  });

  it("WhatsOnChain down → falls back to own live change only", async () => {
    addFunding(10_000);
    broadcastTx.mockResolvedValue(SUCCESS);
    await sendPayment(req({ postId: 1 }));
    wocDown = true;
    expect((await sendPayment(req({ postId: 2 }))).status).toBe("live");
    await expect(getWalletBalances()).rejects.toThrow(/unavailable/);
  });

  it("duplicate WoC outpoints are deduped", async () => {
    addFunding(10_000);
    woc.push({ ...woc[0] });
    expect(await getBalance()).toBe(10_000);
    expect(await getWalletBalances()).toEqual({ totalSats: 10_000, spendableSats: 10_000 });
  });

  it("health totals count unconfirmed coins; spendable does not", async () => {
    addFunding(10_000, 100);
    addFunding(5_000, 0);
    expect(await getWalletBalances()).toEqual({ totalSats: 15_000, spendableSats: 10_000 });
  });
});

describe("WhatsOnChain busy (429 / 5xx): bounded retry on reads only", () => {
  it("unspent 429 once → retried, the payment goes live", async () => {
    addFunding(10_000);
    busy.unspent = [429];
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    expect((await sendPayment(req())).status).toBe("live");
    expect(fetchUrls.filter((u) => u.endsWith("/unspent"))).toHaveLength(2);
  });

  it("tx-hex 429 once → retried, the payment goes live (was source_unavailable)", async () => {
    addFunding(10_000);
    busy.hex = [429];
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    expect((await sendPayment(req())).status).toBe("live");
  });

  it("while retrying, nothing is in the ledger and nothing is broadcast", async () => {
    addFunding(10_000);
    busy.hex = [503, 429];
    const seen: Array<{ entries: number; sends: number }> = [];
    onHexFetch = () =>
      seen.push({ entries: ledger.all().length, sends: broadcastTx.mock.calls.length });
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    expect((await sendPayment(req())).status).toBe("live");
    expect(seen).toEqual([
      { entries: 0, sends: 0 },
      { entries: 0, sends: 0 },
      { entries: 0, sends: 0 },
    ]);
    expect(broadcastTx).toHaveBeenCalledTimes(1);
  });

  it("tx-hex busy on every attempt → not_sent source_unavailable after 3 tries, nothing kept", async () => {
    addFunding(10_000);
    busy.hex = [429, 429, 429];
    expect(await sendPayment(req())).toMatchObject({
      status: "not_sent",
      reason: "source_unavailable",
    });
    expect(fetchUrls.filter((u) => u.endsWith("/hex"))).toHaveLength(3);
    expect(ledger.all()).toHaveLength(0);
    expect(broadcastTx).not.toHaveBeenCalled();
  });

  it("health (strict) still throws after 3 busy answers; non-strict degrades to own change", async () => {
    addFunding(10_000);
    busy.unspent = [429, 429, 429];
    await expect(getWalletBalances()).rejects.toThrow(/unavailable/);
    expect(fetchUrls.filter((u) => u.endsWith("/unspent"))).toHaveLength(3);
    busy.unspent = [429, 429, 429];
    expect(await getBalance()).toBe(0); // no own change → precheck refuses (routes to paid)
  });

  it("tx-hex returning a different tx than asked for → not used (source_unavailable)", async () => {
    const id = addFunding(10_000);
    const other = addFunding(20_000);
    woc.splice(
      woc.findIndex((u) => u.tx_hash === other),
      1
    );
    txHex.set(id, txHex.get(other) as string);
    expect(await sendPayment(req())).toMatchObject({
      status: "not_sent",
      reason: "source_unavailable",
    });
    expect(broadcastTx).not.toHaveBeenCalled();
  });
});

describe("shadow mode hook (step 8)", () => {
  it("called once, with the signed tx, after ARC accepts; not on a held answer", async () => {
    vi.mocked(shadowAfterArcSuccess).mockClear();
    addFunding(10_000);
    addFunding(11_000);
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    const r = await sendPayment(req({ postId: 1 }));
    expect(shadowAfterArcSuccess).toHaveBeenCalledTimes(1);
    const [tx, kind, outcome] = vi.mocked(shadowAfterArcSuccess).mock.calls[0];
    expect((tx as Transaction).id("hex")).toBe((r as { txid: string }).txid);
    expect(kind).toBe("free_boot");
    expect(outcome).toBe("live");

    vi.mocked(shadowAfterArcSuccess).mockClear();
    broadcastTx.mockResolvedValue(ORPHAN);
    await sendPayment(req({ postId: 2 }));
    expect(shadowAfterArcSuccess).toHaveBeenCalledTimes(1);
    expect(vi.mocked(shadowAfterArcSuccess).mock.calls[0][2]).toBe("held"); // ignored by the shadow (not accepted)
  });
});

describe("broadcaster setting (step 6)", () => {
  afterEach(() => __resetProviderSelectionForTests());

  it("a payment answered by the Broadcaster is NOT counted in the ARC tally; ARC answers are", async () => {
    __resetArcStatusForTests();
    addFunding(10_000);
    addFunding(11_000);
    const fake = {
      name: "broadcaster" as const,
      send: vi.fn(async () => ({
        outcome: "live" as const,
        answered: true,
        provider: "broadcaster" as const,
        competingTxs: [],
        code: "SEEN_MULTIPLE_NODES",
        description: "",
      })),
    };
    setProviderSelection(fake, ["free_boot"]);
    vi.mocked(applyServerBroadcastConfig).mockClear();
    expect((await sendPayment(req({ postId: 1 }))).status).toBe("live");
    expect(applyServerBroadcastConfig).toHaveBeenCalledTimes(1); // applied on every send
    expect(fake.send).toHaveBeenCalledTimes(1);
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(arcStatusSnapshot().bySource.server_send).toEqual({});

    __resetProviderSelectionForTests();
    broadcastTx.mockResolvedValueOnce(SUCCESS);
    expect((await sendPayment(req({ postId: 2 }))).status).toBe("live");
    expect(arcStatusSnapshot().bySource.server_send).toEqual({ SEEN_ON_NETWORK: 1 });
  });
});

describe("cross-process guard", () => {
  it("a coin reserved by another connection between selection and insert → nothing broadcast", async () => {
    const file = path.join(os.tmpdir(), `oc-wallet-${Date.now()}-${Math.random()}.db`);
    tmpFiles.push(file);
    const dbA = new Database(file);
    const dbB = new Database(file);
    openDbs.push(dbA, dbB);
    const a = new ServerLedger(dbA);
    const b = new ServerLedger(dbB);
    __setServerLedgerForTests(a);
    const fund = addFunding(10_000);
    // While A fetches the source tx (after selecting `fund`), "process B" signs
    // and records its own payment spending the same coin.
    onHexFetch = () => {
      onHexFetch = null;
      b.tx(() =>
        b.core.add({
          txid: randomHex32(),
          rawTx: "00",
          address: ADDR,
          inputs: [{ txid: fund, vout: 0 }],
          kind: "post_log",
          postId: 99,
        })
      );
    };
    const r = await sendPayment(req({ ledger: a }));
    expect(r).toMatchObject({
      status: "not_sent",
      reason: "ledger_write_failed",
      detail: "coin_reserved",
    });
    expect(broadcastTx).not.toHaveBeenCalled();
    const spending = a
      .all()
      .filter((e) => e.inputs.some((i) => outpointKey(i.txid, i.vout) === `${fund}:0`));
    expect(spending).toHaveLength(1);
  });
});

describe("health holdings — no double count (2026-12-16 live: 198.2M shown for a ~99.1M wallet)", () => {
  it("REPRO: WoC still lists the confirmed coin our unconfirmed tx spent, next to its change → counted once", async () => {
    const fund = addFunding(10_000, 100);
    broadcastTx.mockResolvedValue(SUCCESS);
    const sent = (await sendPayment(req({ kind: "post_log", outputs: [] }))) as { txid: string };
    const change = ledger.get(sent.txid)?.change;
    expect(change).toBeDefined();
    // WhatsOnChain: the spent parent is still listed (height 100) + the new change (height 0).
    woc.push({
      tx_hash: sent.txid,
      tx_pos: change?.vout ?? 0,
      value: change?.satoshis ?? 0,
      height: 0,
    });
    expect(woc.map((u) => u.tx_hash)).toContain(fund);
    const raw = woc.reduce((n, u) => n + u.value, 0); // the old figure
    const b = await getWalletBalances();
    expect(raw).toBe(10_000 + (change?.satoshis ?? 0));
    expect(b.totalSats).toBe(change?.satoshis); // ≈ 10,000 − fee, not ≈ 20,000
    expect(b.spendableSats).toBe(change?.satoshis); // unchanged rule: own live change
  });

  it("a HELD payment counts its change, not its (reserved) input — and not both", async () => {
    addFunding(10_000, 100);
    broadcastTx.mockResolvedValue(ORPHAN);
    const sent = (await sendPayment(req({ kind: "post_log", outputs: [] }))) as { txid: string };
    const change = ledger.get(sent.txid)?.change?.satoshis ?? 0;
    const b = await getWalletBalances();
    expect(b.totalSats).toBe(change);
    expect(b.spendableSats).toBe(0); // held change is never spendable
  });

  it("foreign unconfirmed coins still count toward holdings (not spendable)", async () => {
    addFunding(10_000, 100);
    addFunding(3_000, 0);
    expect(await getWalletBalances()).toEqual({ totalSats: 13_000, spendableSats: 10_000 });
  });

  it("walletHoldings: dedupes WoC, skips reserved outpoints, adds unlisted own change once", () => {
    const woc = [
      { tx_hash: "a".repeat(64), tx_pos: 0, value: 100 },
      { tx_hash: "a".repeat(64), tx_pos: 0, value: 100 },
      { tx_hash: "b".repeat(64), tx_pos: 0, value: 50 },
      { tx_hash: "c".repeat(64), tx_pos: 1, value: 7 },
    ];
    const reserved = new Set([`${"b".repeat(64)}:0`]);
    const own = [
      { txid: "c".repeat(64), vout: 1, satoshis: 7 }, // already listed
      { txid: "d".repeat(64), vout: 2, satoshis: 30 }, // not listed yet
    ];
    expect(walletHoldings(woc, reserved, own)).toBe(137);
  });
});
