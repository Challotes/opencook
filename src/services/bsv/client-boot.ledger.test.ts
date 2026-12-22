/**
 * Send-ledger scenarios for client-boot (DECISIONS.md "Send ledger: a signed
 * payment owns its coins; never rebuild, resend the same tx").
 *
 * Real @bsv/sdk keys/txs; ARC (broadcast seam), WhatsOnChain + boot-confirm
 * (fetch) and localStorage are mocked. All keys are throwaway test keys.
 */

import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { txFundedByPubkey } from "@/lib/boot-funding";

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
/** Full bodies POSTed to boot-confirm (kept apart so confirmCalls stays txid-only). */
let confirmBodies: Array<{ txid: string; rawTx: string; booterPubkey: string }>;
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
      confirmBodies.push(body);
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

function confirmBodyFor(txid: string): string {
  const b = confirmBodies.find((x) => x.txid === txid);
  if (!b) throw new Error(`no confirm body for ${txid}`);
  return b.rawTx;
}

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
  confirmBodies = [];
  confirmStatus = 200;
  confirmBody = null;
  installFetch();
  vi.mocked(broadcastTx).mockReset();
});

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe("client-boot + send ledger", () => {
  it("no Extended Format → nothing stored, nothing sent (broadcaster pre-flip gate 2)", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    const spy = vi.spyOn(Transaction.prototype, "toHexEF").mockImplementation(() => {
      throw new Error("missing source tx");
    });
    try {
      const r = await cb.clientSideBoot(WIF, ADDR, 1, SHARES, PRICE, undefined, undefined, "anon");
      expect(r.status).toBe("error");
      expect(r.error).toMatch(/nothing was sent/);
      expect(sl.getSendLedger().all()).toHaveLength(0);
      expect(broadcastTx).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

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

  it("C3b: every confirm body the client posts passes the server's funding binding (fresh coin, 0-conf chained change, after consolidation)", async () => {
    const { cb } = await loadModules();
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    addFunding(50_000);

    // 1) fresh confirmed coin; 2) chained on boost 1's 0-conf ledger change.
    const r1 = await cb.clientSideBoot(WIF, ADDR, 31, SHARES, PRICE, undefined, undefined, "anon");
    const r2 = await cb.clientSideBoot(WIF, ADDR, 32, SHARES, PRICE, undefined, undefined, "anon");
    expect([r1.status, r2.status]).toEqual(["success", "success"]);

    // 3) consolidation sweep of many small coins, then a boost on its change.
    for (let i = 0; i < 6; i++) addFunding(400);
    const c = await cb.consolidateUtxos(WIF, ADDR);
    expect(c.status).toBe("success");
    const r3 = await cb.clientSideBoot(WIF, ADDR, 33, SHARES, PRICE, undefined, undefined, "anon");
    expect(r3.status).toBe("success");
    // Sanity: the paths under test were really taken.
    const ids = (t: string) =>
      Transaction.fromHex(confirmBodyFor(t)).inputs.map((i) => i.sourceTXID);
    for (const r of [r1, r2, r3]) await cb.postBootConfirm(r.txid as string);
    expect(ids(r2.txid as string)).toContain(r1.txid);
    expect(ids(r3.txid as string)).toContain(c.txid);

    const posted = confirmBodies.filter((x) => [r1.txid, r2.txid, r3.txid].includes(x.txid));
    expect(posted).toHaveLength(3);
    for (const call of posted) {
      expect(call.booterPubkey).toBe(KEY.toPublicKey().toString());
      const tx = Transaction.fromHex(call.rawTx as string);
      expect(tx.id("hex")).toBe(call.txid);
      expect(txFundedByPubkey(tx, call.booterPubkey as string)).toBe(true);
      // Every input (not just one) is unlocked by the identity key today.
      expect(
        tx.inputs.every((i) =>
          txFundedByPubkey({ inputs: [i] } as never, KEY.toPublicKey().toString())
        )
      ).toBe(true);
    }
  }, 20_000);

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

  it("resolver: a 409 'already recorded' counts as recorded; a byte-intrinsic rejected re-send releases inputs", async () => {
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
          : { status: "error", code: "461", description: "unlocking scripts invalid" }) as never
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

    // Backed off: the next resolver pass does not re-POST yet.
    confirmCalls = [];
    confirmStatus = 200;
    confirmBody = null;
    await cb.resolvePendingSends();
    expect(confirmCalls).toHaveLength(0);
    expect(ledger.get(r.txid as string)?.state).toBe("live");

    // Once due, the SAME body is re-posted and recorded.
    ledger.update(r.txid as string, { nextConfirmAt: Date.now() - 1 });
    await cb.resolvePendingSends();
    expect(confirmCalls).toEqual([{ txid: r.txid }]);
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
    expect(vi.mocked(broadcastTx)).toHaveBeenCalledTimes(1); // no rebuild
    const ledger = sl.getSendLedger();
    const mine = ledger.all().find((e) => e.txid !== siblingTxid);
    // No sibling is live: ARC may call both sides a double spend, so THIS one
    // may be the winner — it stays held (inputs reserved, post blocked).
    expect(r).toMatchObject({ status: "pending", txid: mine?.txid });
    expect(mine?.state).toBe("held");
    expect(mine?.note).toMatch(/own unresolved tx/);
    expect(ledger.reservedOutpoints().has(`${fundingOutpoint.txid}:0`)).toBe(true);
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

  // ── Review round 2 (2026-12-16) ─────────────────────────────

  const OFFLINE_ARC = { status: "error", code: "500", description: "fetch failed" };
  const CONFLICT_466 = { status: "error", code: "466", description: "Conflicting tx found" };

  it("M1: an OFFLINE pass over >24h-old held + live entries releases/finalises nothing; the next online pass records both", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const held = await cb.clientSideBoot(WIF, ADDR, 90, SHARES, PRICE);
    expect(held.status).toBe("pending");
    addFunding(30_000);
    vi.mocked(broadcastTx).mockImplementation(
      async (tx: Transaction) => (tx.id("hex") === held.txid ? ORPHAN : SUCCESS) as never
    );
    const live = await cb.clientSideBoot(WIF, ADDR, 91, SHARES, PRICE);
    expect(live.status).toBe("success");
    const ledger = sl.getSendLedger();
    for (const t of [held.txid, live.txid]) {
      ledger.update(t as string, { createdAt: Date.now() - TWO_DAYS });
    }

    // Offline: ARC unreachable (the SDK reports a thrown fetch as code "500")
    // and the boot-confirm fetch throws.
    vi.mocked(broadcastTx).mockResolvedValue(OFFLINE_ARC as never);
    const online = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    await cb.resolvePendingSends();
    expect(ledger.get(held.txid as string)?.state).toBe("held");
    expect(ledger.get(live.txid as string)?.state).toBe("live");
    expect(ledger.get(live.txid as string)?.unrecorded).toBeFalsy();

    // Back online.
    globalThis.fetch = online;
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    await cb.resolvePendingSends();
    for (const t of [held.txid, live.txid]) {
      const e = ledger.get(t as string);
      expect(e?.state).toBe("confirmed");
      expect(e?.unrecorded).toBeFalsy();
    }
    expect(confirmCalls.map((c) => c.txid).sort()).toEqual([held.txid, live.txid].sort());
  });

  for (const code of ["400", "401", "403", "404", "409", "413"]) {
    it(`B1: a generic ${code} from ARC (outage / auth / moved endpoint) is NOT an answer — a >24h held entry stays held, its post stays blocked`, async () => {
      const { cb, sl } = await loadModules();
      addFunding(50_000);
      vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
      const held = await cb.clientSideBoot(WIF, ADDR, 95, SHARES, PRICE);
      expect(held.status).toBe("pending");
      const ledger = sl.getSendLedger();
      ledger.update(held.txid as string, { createdAt: Date.now() - TWO_DAYS });
      vi.mocked(broadcastTx).mockResolvedValue({
        status: "error",
        code,
        description: "Unauthorized / not found",
      } as never);
      await cb.resolvePendingSends();
      expect(ledger.get(held.txid as string)?.state).toBe("held");
      expect(cb.hasUnresolvedSendForPost(95)).toBe(true);
    });
  }

  it("B1: a tx-specific 460 from ARC IS an answer — a >24h held entry is released by the 24h bound", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const held = await cb.clientSideBoot(WIF, ADDR, 96, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.update(held.txid as string, { createdAt: Date.now() - TWO_DAYS });
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "460",
      description: "Not extended format / parent not found",
    } as never);
    await cb.resolvePendingSends();
    expect(ledger.get(held.txid as string)?.state).toBe("released");
  });

  for (const code of ["465", "467", "471", "472", "473", "474"]) {
    it(`H2: a time/policy-dependent ${code} after an orphan does NOT release inputs — stays held, post blocked`, async () => {
      const { cb, sl } = await loadModules();
      addFunding(50_000);
      vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
      const held = await cb.clientSideBoot(WIF, ADDR, 97, SHARES, PRICE);
      expect(held.status).toBe("pending");
      const ledger = sl.getSendLedger();
      expect(ledger.get(held.txid as string)?.hadNonAnswer).toBe(true);

      vi.mocked(broadcastTx).mockResolvedValue({
        status: "error",
        code,
        description: "policy rejection",
      } as never);
      await cb.resolvePendingSends();
      const e = ledger.get(held.txid as string);
      expect(e?.state).toBe("held");
      for (const i of e?.inputs ?? []) {
        expect(ledger.reservedOutpoints().has(`${i.txid}:${i.vout}`)).toBe(true);
      }
      expect(cb.hasUnresolvedSendForPost(97)).toBe(true);
    });
  }

  it("H2: a policy rejection after an orphan is still freed by the 24h bound", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const held = await cb.clientSideBoot(WIF, ADDR, 98, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.update(held.txid as string, { createdAt: Date.now() - TWO_DAYS });
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "465",
      description: "Fee too low",
    } as never);
    await cb.resolvePendingSends();
    expect(ledger.get(held.txid as string)?.state).toBe("released");
  });

  it("H2: the SAME rejection on a first send with no earlier non-answer still releases", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "465",
      description: "Fee too low",
    } as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 99, SHARES, PRICE);
    expect(r.status).toBe("broadcast_failed");
    const ledger = sl.getSendLedger();
    const e = ledger.all().find((x) => x.postId === 99);
    expect(e?.state).toBe("rejected");
    expect(e?.hadNonAnswer).toBeFalsy();
    for (const i of e?.inputs ?? []) {
      expect(ledger.reservedOutpoints().has(`${i.txid}:${i.vout}`)).toBe(false);
    }
  });

  it("H2: a byte-intrinsic rejection (461 / MALFORMED) after an orphan still releases", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const held = await cb.clientSideBoot(WIF, ADDR, 100, SHARES, PRICE);
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "MALFORMED",
      description: "MALFORMED",
    } as never);
    await cb.resolvePendingSends();
    expect(sl.getSendLedger().get(held.txid as string)?.state).toBe("rejected");
  });

  it("H2: a pending entry (tab died mid-send) counts as a non-answer on resend", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const held = await cb.clientSideBoot(WIF, ADDR, 101, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    // Simulate an answer that was never recorded.
    ledger.update(held.txid as string, { state: "pending", hadNonAnswer: undefined });
    vi.mocked(broadcastTx).mockResolvedValue({
      status: "error",
      code: "465",
      description: "Fee too low",
    } as never);
    await cb.resolvePendingSends();
    expect(ledger.get(held.txid as string)?.state).toBe("held");
  });

  it("M1: 429/5xx confirm answers are not 'answered' — a >24h live entry stays live", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 92, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    ledger.update(r.txid as string, { createdAt: Date.now() - TWO_DAYS });
    confirmStatus = 503;
    confirmBody = { error: "Server wallet not configured" };
    await cb.resolvePendingSends();
    expect(confirmCalls).toHaveLength(1);
    expect(ledger.get(r.txid as string)?.state).toBe("live");
  });

  for (const [status, body] of [
    [400, { error: "rawTx does not match txid" }],
    [401, { error: "Invalid signature" }],
    [404, { error: "Post not found" }],
    [422, { error: "Post is unsigned — cannot be booted" }],
    [422, { error: "Transaction does not meet the minimum boot payout", code: "BOOT_UNDERPAID" }],
    [422, { error: "Transaction was not funded by the booter", code: "BOOT_NOT_FUNDED_BY_BOOTER" }],
    [422, { error: "Transaction is not a boost payment", code: "BOOT_TX_IS_SERVER_TX" }],
  ] as const) {
    it(`M2: a deterministic ${status}${"code" in body ? ` ${body.code}` : ""} confirm refusal is terminal — unrecorded, inputs stay reserved, no more POSTs`, async () => {
      const { cb, sl } = await loadModules();
      addFunding(50_000);
      vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
      const r = await cb.clientSideBoot(WIF, ADDR, 93, SHARES, PRICE);
      confirmStatus = status;
      confirmBody = { ...body };
      expect(await cb.postBootConfirm(r.txid as string)).toBe("failed");
      const ledger = sl.getSendLedger();
      const e = ledger.get(r.txid as string);
      expect(e?.state).toBe("confirmed");
      expect(e?.unrecorded).toBe(true);
      for (const i of e?.inputs ?? []) {
        expect(ledger.reservedOutpoints().has(`${i.txid}:${i.vout}`)).toBe(true);
      }
      expect(cb.hasUnresolvedSends()).toBe(false);
      confirmCalls = [];
      await cb.resolvePendingSends();
      expect(confirmCalls).toHaveLength(0);
    });
  }

  it("M2: retryable confirm answers back off (60s doubling, capped at 30 min); a user nudge posts once anyway", async () => {
    const { cb, sl } = await loadModules();
    addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(SUCCESS as never);
    const r = await cb.clientSideBoot(WIF, ADDR, 94, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    const txid = r.txid as string;
    confirmStatus = 202;
    confirmBody = { status: "pending", code: "TX_PENDING" };

    let t0 = Date.now();
    expect(await cb.postBootConfirm(txid)).toBe("pending");
    let next = ledger.get(txid)?.nextConfirmAt as number;
    expect(next - t0).toBeGreaterThanOrEqual(cb.CONFIRM_BACKOFF_BASE_MS);
    expect(next - t0).toBeLessThan(cb.CONFIRM_BACKOFF_BASE_MS + 1_000);

    // Not due → the resolver skips it.
    confirmCalls = [];
    await cb.resolvePendingSends();
    expect(confirmCalls).toHaveLength(0);

    // Due → posted; the delay doubles.
    ledger.update(txid, { nextConfirmAt: Date.now() - 1 });
    t0 = Date.now();
    await cb.resolvePendingSends();
    expect(confirmCalls).toHaveLength(1);
    next = ledger.get(txid)?.nextConfirmAt as number;
    expect(next - t0).toBeGreaterThanOrEqual(2 * cb.CONFIRM_BACKOFF_BASE_MS);

    // Capped.
    ledger.update(txid, { confirmFailures: 20, nextConfirmAt: Date.now() - 1 });
    t0 = Date.now();
    await cb.resolvePendingSends();
    next = ledger.get(txid)?.nextConfirmAt as number;
    expect(next - t0).toBeLessThanOrEqual(cb.CONFIRM_BACKOFF_MAX_MS + 1_000);
    expect(next - t0).toBeGreaterThanOrEqual(cb.CONFIRM_BACKOFF_MAX_MS);

    // A user tap on THIS post ignores the backoff.
    confirmCalls = [];
    confirmStatus = 200;
    confirmBody = null;
    await cb.resolvePendingSends({ nudgePostId: 94 });
    expect(confirmCalls).toEqual([{ txid }]);
    expect(ledger.get(txid)?.state).toBe("confirmed");
  });

  /** Two held boosts (posts 80 / 81) spending the SAME coin, both with real signed bytes. */
  async function twoHeldSiblings() {
    const { cb, sl } = await loadModules();
    const f = addFunding(50_000);
    vi.mocked(broadcastTx).mockResolvedValue(ORPHAN as never);
    const a = await cb.clientSideBoot(WIF, ADDR, 80, SHARES, PRICE);
    const ledger = sl.getSendLedger();
    // (a second tab that hadn't seen A yet) — free the coin so B selects it too.
    ledger.setState(a.txid as string, "released");
    await new Promise((r) => setTimeout(r, 5)); // distinct record ts → distinct txid
    const b = await cb.clientSideBoot(WIF, ADDR, 81, SHARES, PRICE);
    ledger.setState(a.txid as string, "held");
    const coin = `${f.id("hex")}:0`;
    expect(ledger.get(a.txid as string)?.inputs.map((i) => `${i.txid}:${i.vout}`)).toContain(coin);
    expect(ledger.get(b.txid as string)?.inputs.map((i) => `${i.txid}:${i.vout}`)).toContain(coin);
    expect(a.txid).not.toBe(b.txid);
    return { cb, ledger, a: a.txid as string, b: b.txid as string, coin };
  }

  it("M4: two held siblings both called double-spends stay held; then the first to go live wins, the other is rejected, one record, never a rebuild", async () => {
    const { cb, ledger, a, b, coin } = await twoHeldSiblings();
    const sent = new Set<string>();
    vi.mocked(broadcastTx).mockImplementation(async (tx: Transaction) => {
      sent.add(tx.id("hex") as string);
      return CONFLICT_466 as never;
    });
    await cb.resolvePendingSends();
    expect(ledger.get(a)?.state).toBe("held");
    expect(ledger.get(b)?.state).toBe("held");
    expect(cb.hasUnresolvedSendForPost(80)).toBe(true);
    expect(cb.hasUnresolvedSendForPost(81)).toBe(true);
    expect(ledger.reservedOutpoints().has(coin)).toBe(true);

    // ARC now says B is in the mempool; A is still a "double spend".
    vi.mocked(broadcastTx).mockImplementation(async (tx: Transaction) => {
      sent.add(tx.id("hex") as string);
      return (tx.id("hex") === b ? SUCCESS : CONFLICT_466) as never;
    });
    confirmCalls = [];
    await cb.resolvePendingSends();
    await cb.resolvePendingSends();
    expect(ledger.get(b)?.state).toBe("confirmed");
    expect(ledger.get(a)?.state).toBe("rejected");
    expect(confirmCalls).toEqual([{ txid: b }]);
    expect(ledger.reservedOutpoints().has(coin)).toBe(true); // via the winner
    expect([...sent].sort()).toEqual([a, b].sort()); // only the two signed txs, never a rebuild
    expect(cb.hasUnresolvedSends()).toBe(false);
  });

  it("M4: held-vs-held siblings that never go live are both released by the 24h bound", async () => {
    const { cb, ledger, a, b } = await twoHeldSiblings();
    for (const t of [a, b]) ledger.update(t, { createdAt: Date.now() - TWO_DAYS });
    vi.mocked(broadcastTx).mockResolvedValue(CONFLICT_466 as never);
    await cb.resolvePendingSends();
    expect(ledger.get(a)?.state).toBe("released");
    expect(ledger.get(b)?.state).toBe("released");
    expect(cb.hasUnresolvedSendForPost(80)).toBe(false);
    expect(cb.hasUnresolvedSendForPost(81)).toBe(false);
  });
});
