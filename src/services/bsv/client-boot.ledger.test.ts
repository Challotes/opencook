/**
 * Send-ledger scenarios for client-boot (DECISIONS.md "Send ledger: a signed
 * payment owns its coins; never rebuild, resend the same tx").
 *
 * Real @bsv/sdk keys/txs; ARC (broadcast seam), WhatsOnChain + boot-confirm
 * (fetch) and localStorage are mocked. All keys are throwaway test keys.
 */

import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Hoisted so the SAME mock survives vi.resetModules() ("page reloads").
const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ── Fake localStorage (shared across "reloads") ───────────────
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
  clear() {
    this.map.clear();
  }
}

const KEY = PrivateKey.fromRandom();
const WIF = KEY.toWif();
const ADDR = KEY.toPublicKey().toAddress().toString();
const PAYEE = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const PRICE = 2_000;
const SHARES = [{ address: PAYEE, sats: PRICE, type: "platform" }];

/** A funding tx paying ADDR (its own random input so every funding txid differs). */
function fundingTx(sats: number): Transaction {
  const t = new Transaction();
  t.addInput({
    sourceTXID: randomHex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never, // placeholder bytes; never validated
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: sats });
  return t;
}

type WocUtxo = { tx_hash: string; tx_pos: number; value: number; height: number };

let storage: MemStorage;
let wocUtxos: WocUtxo[];
let txHex: Map<string, string>;
let confirmCalls: Array<{ txid: string }>;
let confirmStatus: number;
/** Optional JSON body for boot-confirm responses (defaults to {success}). */
let confirmBody: Record<string, unknown> | null;

function installFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/unspent")) {
      return new Response(JSON.stringify(wocUtxos), { status: 200 });
    }
    if (url.startsWith("/api/tx-hex")) {
      const txid = new URL(url, "http://x").searchParams.get("txid") as string;
      const hex = txHex.get(txid);
      return hex ? new Response(hex, { status: 200 }) : new Response("nf", { status: 404 });
    }
    if (url.startsWith("/api/boot-confirm")) {
      const body = JSON.parse(String(init?.body));
      confirmCalls.push({ txid: body.txid });
      return new Response(JSON.stringify(confirmBody ?? { success: confirmStatus === 200 }), {
        status: confirmStatus,
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

function addFunding(sats: number): Transaction {
  const f = fundingTx(sats);
  const id = f.id("hex") as string;
  txHex.set(id, f.toHex());
  wocUtxos.push({ tx_hash: id, tx_pos: 0, value: sats, height: 0 });
  return f;
}

/** Fresh module instances over the SAME storage = a page reload. */
async function loadModules() {
  vi.resetModules();
  const cb = await import("./client-boot");
  const sl = await import("./send-ledger");
  cb.__setClientBootTimingForTests({ orphanRetryDelayMs: 0, orphanRetries: 1 });
  return { cb, sl };
}

const ORPHAN = {
  status: "error",
  code: "SEEN_IN_ORPHAN_MEMPOOL",
  description: "SEEN_IN_ORPHAN_MEMPOOL",
};
const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };

function inputsOf(tx: Transaction): string[] {
  return tx.inputs.map(
    (i) => `${i.sourceTXID ?? i.sourceTransaction?.id("hex")}:${i.sourceOutputIndex}`
  );
}

beforeEach(() => {
  storage = new MemStorage();
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  wocUtxos = [];
  txHex = new Map();
  confirmCalls = [];
  confirmStatus = 200;
  confirmBody = null;
  installFetch();
  vi.mocked(broadcastTx).mockReset();
});

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("client-boot + send ledger", () => {
  it("(a) boost 1 live, boost 2 orphan-held → boost 3 never touches boost 1's change and boost 2 is never rebuilt", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);

    // Boost 1 → live
    vi.mocked(broadcastTx).mockResolvedValueOnce(SUCCESS as never);
    const r1 = await cb.clientSideBoot(WIF, ADDR, 1, SHARES, PRICE, undefined, undefined, "anon");
    expect(r1.status).toBe("success");
    const ledger = sl.getSendLedger();
    const e1 = ledger.get(r1.txid as string);
    expect(e1?.state).toBe("live");
    const boost1Change = `${e1?.change?.txid}:${e1?.change?.vout}`;
    // Stored confirm body is signed for exactly this txid.
    expect(e1?.confirm?.txid).toBe(r1.txid);

    // Boost 2 chains on boost 1's change → ARC holds it as an orphan (every send).
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r2 = await cb.clientSideBoot(WIF, ADDR, 2, SHARES, PRICE, undefined, undefined, "anon");
    expect(r2.status).toBe("pending");
    const e2 = ledger.get(r2.txid as string);
    expect(e2?.state).toBe("held");
    expect(e2?.inputs.map((i) => `${i.txid}:${i.vout}`)).toContain(boost1Change);
    // Held change is never offered for chaining.
    expect(ledger.spendableChange(ADDR).some((c) => c.txid === r2.txid)).toBe(false);

    // Boost 3 (different post) with a fresh deposit available.
    addFunding(40_000);
    const sent: Transaction[] = [];
    vi.mocked(broadcastTx).mockImplementation(async (tx: Transaction) => {
      sent.push(tx);
      return (tx.id("hex") === r2.txid ? ORPHAN : SUCCESS) as never;
    });
    const r3 = await cb.clientSideBoot(WIF, ADDR, 3, SHARES, PRICE, undefined, undefined, "anon");
    expect(r3.status).toBe("success");

    // The resolver re-sent boost 2's SAME bytes (same txid) — never a rebuild.
    const resentIds = sent.map((t) => t.id("hex"));
    expect(resentIds).toContain(r2.txid);
    const boot3 = sent.find((t) => t.id("hex") === r3.txid) as Transaction;
    expect(inputsOf(boot3)).not.toContain(boost1Change);
    // No tx other than boost 2 itself ever spent boost 1's change.
    for (const t of sent) {
      if (t.id("hex") !== r2.txid) expect(inputsOf(t)).not.toContain(boost1Change);
    }
    // Exactly one payment exists for post 2.
    expect(ledger.all().filter((e) => e.postId === 2)).toHaveLength(1);
  });

  it("a second tap on a post with an unresolved send returns pending without building", async () => {
    const { cb } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r1 = await cb.clientSideBoot(WIF, ADDR, 7, SHARES, PRICE);
    expect(r1.status).toBe("pending");
    const callsBefore = vi.mocked(broadcastTx).mock.calls.length;
    const r2 = await cb.clientSideBoot(WIF, ADDR, 7, SHARES, PRICE);
    expect(r2).toMatchObject({ status: "pending", txid: r1.txid });
    // Only the resolver's re-send of the SAME tx happened.
    const newCalls = vi.mocked(broadcastTx).mock.calls.slice(callsBefore);
    expect(newCalls.every(([t]) => (t as Transaction).id("hex") === r1.txid)).toBe(true);
    expect(cb.hasUnresolvedSendForPost(7)).toBe(true);
  });

  it("(b) conflict whose competitor is OUR earlier payment → pending on the original, no rebuild", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    // Original payment for post 5 went out, then (wrongly) got released.
    vi.mocked(broadcastTx).mockResolvedValueOnce(ORPHAN as never);
    vi.mocked(broadcastTx).mockResolvedValueOnce(ORPHAN as never);
    const r1 = await cb.clientSideBoot(WIF, ADDR, 5, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.setState(r1.txid as string, "released");
    await new Promise((r) => setTimeout(r, 5)); // distinct record ts → distinct txid

    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [r1.txid] },
    } as never);
    confirmStatus = 200;
    const calls0 = vi.mocked(broadcastTx).mock.calls.length;
    const r2 = await cb.clientSideBoot(WIF, ADDR, 5, SHARES, PRICE);
    expect(r2).toMatchObject({ status: "pending", txid: r1.txid });
    expect(vi.mocked(broadcastTx).mock.calls.length - calls0).toBe(1); // one send, no rebuild
    const dup = ledger.all().find((e) => e.postId === 5 && e.txid !== r1.txid);
    expect(dup?.state).toBe("rejected");
    // The original was followed: revived as live and recorded once.
    expect(["live", "confirmed"]).toContain(ledger.get(r1.txid as string)?.state);
  });

  it("(c) conflict with a FOREIGN tx → broadcast_failed, no rebuild, coin stays out of selection", async () => {
    const { cb, sl } = await loadModules();
    const f = addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: ["f".repeat(64)] },
    } as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 9, SHARES, PRICE);
    expect(r.status).toBe("broadcast_failed");
    expect(vi.mocked(broadcastTx)).toHaveBeenCalledTimes(1);
    const ledger = sl.getSendLedger();
    const e = ledger.all()[0];
    expect(e.state).toBe("rejected");
    expect(ledger.reservedOutpoints().has(`${f.id("hex")}:0`)).toBe(true);
    // Within the cooldown the post stays blocked: no build, no broadcast.
    expect(cb.hasUnresolvedSendForPost(9)).toBe(true);
    const blocked = await cb.clientSideBoot(WIF, ADDR, 9, SHARES, PRICE);
    expect(blocked.status).toBe("pending");
    expect(vi.mocked(broadcastTx)).toHaveBeenCalledTimes(1);
    // After the cooldown: the coin is still reserved → insufficient funds (never
    // a rebuild from the same coin).
    ledger.update(e.txid, { lastSentAt: Date.now() - sl.FOREIGN_CONFLICT_COOLDOWN_MS - 1 });
    expect(cb.hasUnresolvedSendForPost(9)).toBe(false);
    const r2 = await cb.clientSideBoot(WIF, ADDR, 9, SHARES, PRICE);
    expect(r2.status).toBe("insufficient_funds");
    expect(vi.mocked(broadcastTx)).toHaveBeenCalledTimes(1);
  });

  it("(d) resolver: held → live posts the stored confirm exactly once", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 11, SHARES, PRICE);
    expect(r.status).toBe("pending");
    expect(confirmCalls).toHaveLength(0);

    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "257",
      description: "already known",
    } as never);
    await Promise.all([cb.resolvePendingSends(), cb.resolvePendingSends()]);
    await cb.resolvePendingSends();
    expect(confirmCalls).toEqual([{ txid: r.txid }]);
    expect(sl.getSendLedger().get(r.txid as string)?.state).toBe("confirmed");
    expect(cb.hasUnresolvedSends()).toBe(false);

    // The resolver re-sent the SAME bytes it signed (EF round-trip keeps the txid).
    const resent = vi.mocked(broadcastTx).mock.calls.at(-1)?.[0] as Transaction;
    expect(resent.id("hex")).toBe(r.txid);
    expect(() => resent.toHexEF()).not.toThrow();
  });

  it("resolver: a 409 'already recorded' counts as recorded; a rejected re-send releases inputs", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const a = await cb.clientSideBoot(WIF, ADDR, 21, SHARES, PRICE);
    addFunding(30_000); // (selection would otherwise sweep both coins into `a`)
    const b = await cb.clientSideBoot(WIF, ADDR, 22, SHARES, PRICE);
    expect(a.status).toBe("pending");
    expect(b.status).toBe("pending");

    confirmStatus = 409;
    vi.mocked(broadcastTx).mockImplementation(
      async (tx: Transaction) =>
        (tx.id("hex") === a.txid
          ? SUCCESS
          : { status: "error", code: "465", description: "Fee too low" }) as never
    );
    await cb.resolvePendingSends();
    const ledger = sl.getSendLedger();
    expect(ledger.get(a.txid as string)?.state).toBe("confirmed");
    const eb = ledger.get(b.txid as string);
    expect(eb?.state).toBe("rejected");
    for (const i of eb?.inputs ?? []) {
      expect(ledger.reservedOutpoints().has(`${i.txid}:${i.vout}`)).toBe(false);
    }
  });

  it("(e) a reload mid-chain keeps the reservation (and never chains on held change)", async () => {
    const first = await loadModules();
    let cb = first.cb;
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValueOnce(SUCCESS as never);
    const r1 = await cb.clientSideBoot(WIF, ADDR, 31, SHARES, PRICE);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r2 = await cb.clientSideBoot(WIF, ADDR, 32, SHARES, PRICE);
    expect(r2.status).toBe("pending");

    // Reload: fresh module state, same localStorage. WoC still (stale) lists the
    // original funding coin AND (say) boost 1's change once indexed.
    const reloaded = await loadModules();
    cb = reloaded.cb;
    const sl = reloaded.sl;
    const e1 = sl.getSendLedger().get(r1.txid as string);
    wocUtxos.push({
      tx_hash: r1.txid as string,
      tx_pos: e1?.change?.vout as number,
      value: e1?.change?.satoshis as number,
      height: 0,
    });
    txHex.set(r1.txid as string, e1?.rawTx as string);

    const sent: Transaction[] = [];
    vi.mocked(broadcastTx).mockImplementation(async (tx: Transaction) => {
      sent.push(tx);
      return ORPHAN as never;
    });
    const r3 = await cb.clientSideBoot(WIF, ADDR, 33, SHARES, PRICE);
    // Every coin is owned by a signed payment → nothing to build with.
    expect(r3.status).toBe("insufficient_funds");
    // Only boost 2 was re-sent (same bytes).
    expect(sent.every((t) => t.id("hex") === r2.txid)).toBe(true);
  });

  it("ledger write failure → nothing is broadcast", async () => {
    const { cb } = await loadModules();
    addFunding(50_000);
    storage.setItem = () => {
      throw new Error("QuotaExceeded");
    };
    const r = await cb.clientSideBoot(WIF, ADDR, 41, SHARES, PRICE);
    expect(r.status).toBe("error");
    expect(vi.mocked(broadcastTx)).not.toHaveBeenCalled();
  });

  // ── Review fixes (2026-12-16) ───────────────────────────────

  const TWO_DAYS = 2 * 24 * 60 * 60 * 1000;

  it("M1: 2-day-old HELD entry that ARC now accepts → re-sent, confirmed and recorded (not released first)", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 61, SHARES, PRICE);
    expect(r.status).toBe("pending");
    const ledger = sl.getSendLedger();
    ledger.update(r.txid as string, {
      createdAt: Date.now() - TWO_DAYS,
      lastSentAt: Date.now() - TWO_DAYS,
    });

    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    await cb.resolvePendingSends();
    const resent = vi.mocked(broadcastTx).mock.calls.at(-1)?.[0] as Transaction;
    expect(resent.id("hex")).toBe(r.txid);
    expect(confirmCalls).toEqual([{ txid: r.txid }]);
    const e = ledger.get(r.txid as string);
    expect(e?.state).toBe("confirmed");
    expect(e?.unrecorded).toBeFalsy();
  });

  it("M1: 2-day-old LIVE entry whose confirm now succeeds → recorded (not written off unrecorded)", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 62, SHARES, PRICE);
    expect(r.status).toBe("success");
    const ledger = sl.getSendLedger();
    expect(ledger.get(r.txid as string)?.state).toBe("live"); // confirm never posted
    ledger.update(r.txid as string, { createdAt: Date.now() - TWO_DAYS });

    await cb.resolvePendingSends();
    expect(confirmCalls).toEqual([{ txid: r.txid }]);
    const e = ledger.get(r.txid as string);
    expect(e?.state).toBe("confirmed");
    expect(e?.unrecorded).toBeFalsy();
  });

  it("M1: 2-day-old held entry still held after its final re-send → released (bound still holds)", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 63, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.update(r.txid as string, { createdAt: Date.now() - TWO_DAYS });
    const calls0 = vi.mocked(broadcastTx).mock.calls.length;
    await cb.resolvePendingSends();
    expect(vi.mocked(broadcastTx).mock.calls.length - calls0).toBe(1); // final re-send happened
    expect(ledger.get(r.txid as string)?.state).toBe("released");
  });

  it("M2: a live boost whose confirm answers 422 TX_REJECTED keeps retrying, then records", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    confirmStatus = 422;
    confirmBody = { error: "Transaction was rejected by the network", code: "TX_REJECTED" };
    const r = await cb.clientSideBoot(WIF, ADDR, 64, SHARES, PRICE);
    expect(r.status).toBe("success");
    expect(await cb.postBootConfirm(r.txid as string)).toBe("retry");
    const ledger = sl.getSendLedger();
    expect(ledger.get(r.txid as string)?.state).toBe("live");
    expect(ledger.get(r.txid as string)?.unrecorded).toBeFalsy();
    expect(cb.hasUnresolvedSends()).toBe(true);

    // Other 4xx too.
    confirmStatus = 404;
    confirmBody = { error: "Post not found" };
    await cb.resolvePendingSends();
    expect(ledger.get(r.txid as string)?.state).toBe("live");

    confirmStatus = 200;
    confirmBody = null;
    await cb.resolvePendingSends();
    expect(ledger.get(r.txid as string)?.state).toBe("confirmed");
    expect(ledger.get(r.txid as string)?.unrecorded).toBeFalsy();
  });

  it("M2: a live boost refused for 24h is finalised unrecorded only AFTER a final confirm attempt", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    confirmStatus = 422;
    confirmBody = { code: "TX_REJECTED" };
    const r = await cb.clientSideBoot(WIF, ADDR, 65, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.update(r.txid as string, { createdAt: Date.now() - TWO_DAYS });
    confirmCalls = [];
    await cb.resolvePendingSends();
    expect(confirmCalls).toEqual([{ txid: r.txid }]);
    const e = ledger.get(r.txid as string);
    expect(e?.state).toBe("confirmed");
    expect(e?.unrecorded).toBe(true);
    // Inputs stay reserved (the coins ARE spent).
    for (const i of e?.inputs ?? []) {
      expect(ledger.reservedOutpoints().has(`${i.txid}:${i.vout}`)).toBe(true);
    }
  });

  it("M4: conflict with EMPTY competingTxs where another ledger entry shares the input → follows it, no rebuild", async () => {
    const { cb, sl } = await loadModules();
    const f = addFunding(50_000);
    const fundingOutpoint = { txid: f.id("hex") as string, vout: 0 };
    const siblingTxid = randomHex32();
    // Another tab signs a payment from the SAME coin after our selection but
    // before ARC answers us; ARC's 466 body names no competitor.
    vi.mocked(broadcastTx).mockImplementation(async () => {
      sl.getSendLedger().add({
        txid: siblingTxid,
        rawTx: "00",
        address: ADDR,
        inputs: [fundingOutpoint],
        kind: "boot",
        postId: 70,
        state: "held",
      });
      return { status: "error", code: "466", description: "Conflicting tx found" } as never;
    });
    const r = await cb.clientSideBoot(WIF, ADDR, 70, SHARES, PRICE);
    expect(r).toMatchObject({ status: "pending", txid: siblingTxid });
    expect(vi.mocked(broadcastTx)).toHaveBeenCalledTimes(1); // no rebuild
    const ledger = sl.getSendLedger();
    const mine = ledger.all().find((e) => e.txid !== siblingTxid);
    expect(mine?.state).toBe("rejected");
    expect(mine?.note).toMatch(/own tx/);
    // The sibling is NOT promoted to live without proof.
    expect(ledger.get(siblingTxid)?.state).toBe("held");
    expect(cb.hasUnresolvedSendForPost(70)).toBe(true);
  });

  it("M4: conflict with empty competingTxs and NO sharing entry → foreign; post blocked for the cooldown", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "466",
      description: "Conflicting tx found",
    } as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 71, SHARES, PRICE);
    expect(r.status).toBe("broadcast_failed");
    const e = sl.getSendLedger().all()[0];
    expect(e.keepInputsReserved).toBe(true);
    expect(cb.hasUnresolvedSendForPost(71)).toBe(true);
  });
});
