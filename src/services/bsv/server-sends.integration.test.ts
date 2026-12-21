/**
 * Batch C integration scenarios — the server wallet on the send ledger, end to
 * end over the real schema (in-memory SQLite singleton), real @bsv/sdk keys/txs
 * (throwaway, generated per run), the real orchestrator / post logging /
 * resolver / anchor sweep. Only ARC (the `broadcastTx` seam) and WhatsOnChain
 * (`fetch`) are mocked.
 *
 * DECISIONS "Server wallet adopts the send ledger (Batch C)": a signed payment
 * owns its coins; never rebuild it, resend the same tx.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import { __resetArcStatusForTests, arcStatusSnapshot } from "@/lib/arc-status-stats";
import { db } from "@/lib/db";
import { dailySpendStatus, postLogCostSats } from "@/lib/server-spend-budget";
import { executeBoot } from "@/services/fairness/boot-orchestrator";
import { sweepOrphans } from "./anchor-sweep";
import { logPostOnChain } from "./onchain";
import { serverLedgerFor } from "./server-ledger";
import { __setResolverTimingForTests, resolveServerSends } from "./server-resolver";
import { __resetWalletForTests, __setWalletTimingForTests, sendPayment } from "./wallet";
import { __setWocDepsForTests } from "./woc-fetch";

// ── Fixtures ───────────────────────────────────────────────────

const SERVER = PrivateKey.fromRandom();
const SERVER_ADDR = SERVER.toPublicKey().toAddress().toString();
const BOOSTER = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const BOOSTER_2 = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const H = 60 * 60 * 1000;

const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };
const ALREADY_KNOWN = { status: "error", code: "257", description: "Transaction already known" };
const ORPHAN = { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL", description: "orphan" };

let woc: Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
let txHex: Map<string, string>;

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function addFunding(sats: number, height = 800_000): string {
  const t = new Transaction();
  t.addInput({
    sourceTXID: randomHex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(SERVER_ADDR) as never, // placeholder; never validated
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(SERVER_ADDR), satoshis: sats });
  const id = t.id("hex") as string;
  txHex.set(id, t.toHex());
  woc.push({ tx_hash: id, tx_pos: 0, value: sats, height });
  return id;
}

function installFetch() {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/unspent")) return new Response(JSON.stringify(woc), { status: 200 });
    const m = url.match(/\/tx\/([0-9a-f]{64})\/hex$/);
    if (m) {
      const hex = txHex.get(m[1]);
      return hex ? new Response(hex, { status: 200 }) : new Response("nf", { status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
}

function insertPost(minutesAgo = 0): number {
  const pk = PrivateKey.fromRandom().toPublicKey().toString();
  const r = db
    .prepare(
      `INSERT INTO posts (content, author_name, signature, pubkey, content_id, created_at)
       VALUES (?, 'anon_it00', 'sig', ?, ?, datetime('now', ?))`
    )
    .run(`post ${Math.random()}`, pk, "c".repeat(64), `-${minutesAgo} minutes`);
  return r.lastInsertRowid as number;
}

const ledger = () => serverLedgerFor(db);
const sentTxids = () =>
  broadcastTx.mock.calls.map((c) => (c[0] as Transaction).id("hex") as string);
const grantsUsed = (addr = BOOSTER) =>
  (
    db.prepare("SELECT free_boots_used FROM boot_grants WHERE pubkey = ?").get(addr) as
      | { free_boots_used: number }
      | undefined
  )?.free_boots_used ?? 0;
const count = (sql: string, ...args: unknown[]) =>
  (db.prepare(sql).get(...args) as { c: number }).c;

const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BSV_SERVER_WIF = SERVER.toWif(); // throwaway test key
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  __setWocDepsForTests({ sleep: async () => {} }); // no real WoC backoff waits
  __resetWalletForTests();
  __setWalletTimingForTests({ orphanRetries: 1, orphanRetryDelayMs: 0, broadcastTimeoutMs: 50 });
  __setResolverTimingForTests({ resendTimeoutMs: 50, baseBackoffMs: 0 });
  for (const t of ["payouts", "bootboard", "boot_grants", "server_sends", "posts"]) {
    db.exec(`DELETE FROM ${t}`);
  }
  woc = [];
  txHex = new Map();
  installFetch();
  broadcastTx.mockReset();
});

afterEach(() => {
  __setWocDepsForTests();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
});

// ── Scenarios ──────────────────────────────────────────────────

describe("free boosts", () => {
  it("orphan → held → the resolver re-sends the SAME tx → live → recorded exactly once", async () => {
    addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);

    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(r).toMatchObject({ success: false, indeterminate: true, isFree: true });
    const txid = r.txid as string;
    expect(ledger().get(txid)?.state).toBe("held");
    expect(grantsUsed()).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM bootboard")).toBe(0);

    broadcastTx.mockResolvedValue(SUCCESS);
    await resolveServerSends(db);
    await resolveServerSends(db); // a second pass must not record again

    expect(ledger().get(txid)?.state).toBe("confirmed");
    expect(count("SELECT COUNT(*) AS c FROM bootboard WHERE post_id = ?", postId)).toBe(1);
    expect(count("SELECT COUNT(*) AS c FROM payouts WHERE txid != ?", txid)).toBe(0);
    expect(count("SELECT COUNT(*) AS c FROM payouts WHERE txid = ?", txid)).toBeGreaterThan(0);
    expect(new Set(sentTxids())).toEqual(new Set([txid])); // the same bytes every time
    expect(grantsUsed()).toBe(1);
  });

  it("a broadcast timeout that actually landed → resend answers already-known → recorded once, no second tx", async () => {
    addFunding(50_000);
    addFunding(40_000); // a coin a rebuild could have used
    const postId = insertPost();
    broadcastTx.mockImplementationOnce(() => new Promise(() => {})); // never answers

    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(r.indeterminate).toBe(true);

    broadcastTx.mockResolvedValue(ALREADY_KNOWN);
    await resolveServerSends(db);

    expect(ledger().get(r.txid as string)?.state).toBe("confirmed");
    expect(count("SELECT COUNT(*) AS c FROM bootboard")).toBe(1);
    expect(new Set(sentTxids()).size).toBe(1);
    expect(ledger().all()).toHaveLength(1);
  });

  it("conflict with our own earlier payment → follow it (H1: a released one is revived AND recorded), no rebuild", async () => {
    addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    const held = r.txid as string;

    // An earlier payment for the same boost, already released by the 24h bound
    // (e.g. from before a restart) — it actually made it into the mempool.
    const earlier = randomHex32();
    const meta = JSON.parse(ledger().get(held)?.meta ?? "{}");
    ledger().tx(() =>
      ledger().core.add({
        txid: earlier,
        rawTx: "00",
        address: SERVER_ADDR,
        inputs: [{ txid: randomHex32(), vout: 0 }],
        kind: "free_boot",
        postId,
        actor: BOOSTER,
        meta: JSON.stringify(meta),
        state: "released",
      })
    );

    broadcastTx.mockReset();
    broadcastTx.mockResolvedValue({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [earlier] },
    });
    await resolveServerSends(db);

    expect(ledger().get(held)?.state).toBe("rejected");
    expect(ledger().get(earlier)?.state).toBe("confirmed"); // revived → live → recorded
    expect(count("SELECT COUNT(*) AS c FROM payouts WHERE txid = ?", earlier)).toBeGreaterThan(0);
    expect(count("SELECT COUNT(*) AS c FROM bootboard")).toBe(1);
    expect(sentTxids()).toEqual([held]); // only the resend; nothing rebuilt
    expect(grantsUsed()).toBe(1);
  });

  it("foreign conflict → rejected, the coin stays reserved, no rebuild; a retap is a NEW payment on another coin with a new grant", async () => {
    const coin = addFunding(50_000);
    const other = addFunding(40_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValueOnce({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [randomHex32()] },
    });
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(r.success).toBe(false);
    expect(r.indeterminate).toBeUndefined();
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    expect(ledger().reservedOutpoints().has(`${coin}:0`)).toBe(true);
    expect(grantsUsed()).toBe(1); // no refund

    broadcastTx.mockResolvedValue(SUCCESS);
    const retap = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(retap.success).toBe(true);
    const inputs = (broadcastTx.mock.calls[1][0] as Transaction).inputs.map((i) =>
      i.sourceTransaction?.id("hex")
    );
    expect(inputs).toEqual([other]);
    expect(grantsUsed()).toBe(2);
  });

  it("H3: two concurrent boosts of one post by one booster → one grant, one tx", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);

    const [a, b] = await Promise.all([
      executeBoot(db, postId, BOOSTER, "anon_boost"),
      executeBoot(db, postId, BOOSTER, "anon_boost"),
    ]);

    expect(grantsUsed()).toBe(1);
    expect(ledger().all()).toHaveLength(1);
    expect(new Set(sentTxids()).size).toBe(1);
    const results = [a, b];
    expect(results.every((x) => x.indeterminate === true)).toBe(true);
    expect(results.filter((x) => x.alreadyConfirming === true)).toHaveLength(1);
    expect(a.txid).toBe(b.txid);
  });

  it("H4: a late-recorded boost never displaces a NEWER Bootboard holder", async () => {
    addFunding(50_000);
    const postId = insertPost();
    const otherPost = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");

    // While it was confirming, someone else's (paid) boost took the spot.
    db.prepare(
      "INSERT INTO bootboard (post_id, boosted_by, booted_at) VALUES (?, ?, datetime('now', '+1 minute'))"
    ).run(otherPost, BOOSTER_2);

    broadcastTx.mockResolvedValue(SUCCESS);
    await resolveServerSends(db);

    expect(ledger().get(r.txid as string)?.state).toBe("confirmed");
    const holder = db
      .prepare("SELECT post_id FROM bootboard WHERE held_until IS NULL")
      .all() as Array<{ post_id: number }>;
    expect(holder).toEqual([{ post_id: otherPost }]);
    const late = db.prepare("SELECT held_until FROM bootboard WHERE post_id = ?").get(postId) as {
      held_until: string | null;
    };
    expect(late.held_until).not.toBeNull();
  });

  it("crash windows: left pending (never sent) and left live (not recorded) → one pass finishes each once", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const p1 = insertPost();
    const p2 = insertPost();
    broadcastTx.mockResolvedValue(SUCCESS);
    const a = await executeBoot(db, p1, BOOSTER, "anon_boost");
    // Simulate "live but crashed before recording": undo the record.
    db.exec("DELETE FROM payouts");
    db.exec("DELETE FROM bootboard");
    ledger().setState(a.txid as string, "live");

    // Simulate "signed + written, crashed before broadcast".
    broadcastTx.mockImplementationOnce(() => new Promise(() => {}));
    const b = await executeBoot(db, p2, BOOSTER_2, "anon_two");
    ledger().setState(b.txid as string, "pending");

    broadcastTx.mockResolvedValue(SUCCESS);
    await resolveServerSends(db);
    await resolveServerSends(db);

    expect(ledger().get(a.txid as string)?.state).toBe("confirmed");
    expect(ledger().get(b.txid as string)?.state).toBe("confirmed");
    expect(count("SELECT COUNT(*) AS c FROM bootboard")).toBe(2);
    expect(count("SELECT COUNT(DISTINCT txid) AS c FROM payouts")).toBe(2);
  });
});

describe("post logging — one tx per post", () => {
  it("held post: the sweep never builds a second tx; the resolver re-sends the SAME tx; spend counted once", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const postId = insertPost(5); // old enough for the sweep
    const content = (
      db.prepare("SELECT content FROM posts WHERE id = ?").get(postId) as { content: string }
    ).content;
    const spentBefore = dailySpendStatus().spentSats;
    broadcastTx.mockResolvedValue(ORPHAN);

    const first = await logPostOnChain(postId, {
      content,
      author: "anon_it00",
      signature: "sig",
      pubkey: null,
      cid: null,
    });
    expect(first.status).toBe("pending");
    await sweepOrphans(db);
    await sweepOrphans(db);
    // A direct second attempt is refused inside the insert transaction.
    const again = await logPostOnChain(postId, {
      content,
      author: "anon_it00",
      signature: "sig",
      pubkey: null,
      cid: null,
    });
    expect(again).toMatchObject({ status: "not_sent", reason: "commit_refused" });

    broadcastTx.mockResolvedValue(SUCCESS);
    await resolveServerSends(db);

    const txid = (first as { txid: string }).txid;
    const row = db.prepare("SELECT tx_id FROM posts WHERE id = ?").get(postId) as {
      tx_id: string | null;
    };
    expect(row.tx_id).toBe(txid);
    expect(new Set(sentTxids())).toEqual(new Set([txid]));
    expect(
      ledger()
        .all()
        .filter((e) => e.postId === postId)
    ).toHaveLength(1);
    expect(dailySpendStatus().spentSats - spentBefore).toBe(postLogCostSats(content));
  });

  it("a definitively rejected post log → the sweep builds a new tx for it", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const postId = insertPost(5);
    broadcastTx.mockResolvedValueOnce({ status: "error", code: "461", description: "invalid" });
    const first = await logPostOnChain(postId, {
      content: "x",
      author: "a",
      signature: null,
      pubkey: null,
      cid: null,
    });
    expect(first.status).toBe("rejected");
    broadcastTx.mockResolvedValue(SUCCESS);
    await sweepOrphans(db);
    const row = db.prepare("SELECT tx_id FROM posts WHERE id = ?").get(postId) as {
      tx_id: string | null;
    };
    expect(row.tx_id).not.toBeNull();
    expect(row.tx_id).not.toBe((first as { txid: string }).txid);
  });
});

describe("resolver policy", () => {
  it("kill-switch pauses re-sends; live entries are still recorded; nothing expires", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const p1 = insertPost();
    const p2 = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);
    const held = await executeBoot(db, p1, BOOSTER, "anon_boost");
    broadcastTx.mockResolvedValue(SUCCESS);
    const live = await executeBoot(db, p2, BOOSTER_2, "anon_two");
    db.exec("DELETE FROM payouts");
    db.exec("DELETE FROM bootboard");
    ledger().setState(live.txid as string, "live");
    // Make the held one old enough to expire.
    db.prepare("UPDATE server_sends SET created_at = created_at - ? WHERE txid = ?").run(
      25 * H,
      held.txid
    );

    process.env.BSV_WALLET_SPEND_DISABLED = "true";
    broadcastTx.mockClear();
    const rep = await resolveServerSends(db);

    expect(rep.paused).toBe(true);
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(ledger().get(live.txid as string)?.state).toBe("confirmed");
    expect(ledger().get(held.txid as string)?.state).toBe("held");
  });

  it("24h bound: an offline pass releases nothing; an answered final resend releases (and alerts for a free boost)", async () => {
    addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    db.prepare("UPDATE server_sends SET created_at = created_at - ? WHERE txid = ?").run(
      25 * H,
      r.txid
    );
    const alerts = vi.spyOn(console, "error").mockImplementation(() => {});

    broadcastTx.mockRejectedValue(new Error("fetch failed")); // ARC unreachable
    await resolveServerSends(db);
    expect(ledger().get(r.txid as string)?.state).toBe("held");

    broadcastTx.mockResolvedValue(ORPHAN); // a real answer: still held
    await resolveServerSends(db);
    expect(ledger().get(r.txid as string)?.state).toBe("released");
    expect(alerts.mock.calls.some((c) => String(c[0]).includes("[OpenCook ALERT]"))).toBe(true);
    expect(count("SELECT COUNT(*) AS c FROM bootboard")).toBe(0); // never recorded
  });

  it("H2 at the resolver: a timeout (non-answer), then a resend answered 465 → stays held, inputs reserved", async () => {
    const coin = addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockImplementationOnce(() => new Promise(() => {})); // timeout
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(ledger().get(r.txid as string)?.hadNonAnswer).toBe(true);

    broadcastTx.mockResolvedValue({ status: "error", code: "465", description: "fee too low" });
    await resolveServerSends(db);

    expect(ledger().get(r.txid as string)?.state).toBe("held");
    expect(ledger().reservedOutpoints().has(`${coin}:0`)).toBe(true);
  });

  it("restart (new module instance, new connection, same DB file) keeps reservations and the 0-conf chain", async () => {
    const file = path.join(os.tmpdir(), `oc-restart-${Date.now()}-${Math.random()}.db`);
    const c1 = new Database(file);
    try {
      const l1 = serverLedgerFor(c1);
      const coin = addFunding(50_000);
      broadcastTx.mockResolvedValueOnce(SUCCESS); // post 1 live → its change is chainable
      const p1 = await sendPayment({
        outputs: [{ lockingScript: new P2PKH().lock(BOOSTER), satoshis: 1_000 }],
        kind: "post_log",
        postId: 1,
        ledger: l1,
      });
      expect(p1.status).toBe("live");
      broadcastTx.mockResolvedValueOnce(ORPHAN).mockResolvedValueOnce(ORPHAN); // post 2 held
      const p2 = await sendPayment({
        outputs: [{ lockingScript: new P2PKH().lock(BOOSTER), satoshis: 1_000 }],
        kind: "post_log",
        postId: 2,
        ledger: l1,
      });
      expect(p2.status).toBe("pending");

      // ── "redeploy": fresh module graph + a new connection to the same file ──
      vi.resetModules();
      const w2 = await import("./wallet");
      const sl2 = await import("./server-ledger");
      w2.__setWalletTimingForTests({ orphanRetries: 0, broadcastTimeoutMs: 50 });
      const c2 = new Database(file);
      try {
        const l2 = new sl2.ServerLedger(c2);
        expect(l2.reservedOutpoints().has(`${coin}:0`)).toBe(true);
        // The held post 2 spent post 1's change → nothing spendable is left.
        broadcastTx.mockReset();
        const p3 = await w2.sendPayment({
          outputs: [{ lockingScript: new P2PKH().lock(BOOSTER), satoshis: 1_000 }],
          kind: "post_log",
          postId: 3,
          ledger: l2,
        });
        expect(p3).toMatchObject({ status: "not_sent", reason: "insufficient_funds" });
        expect(broadcastTx).not.toHaveBeenCalled();
        // Post 2 goes live (as the resolver would find) → its change chains at 0-conf.
        l2.setState((p2 as { txid: string }).txid, "live");
        broadcastTx.mockResolvedValue(SUCCESS);
        const p4 = await w2.sendPayment({
          outputs: [{ lockingScript: new P2PKH().lock(BOOSTER), satoshis: 1_000 }],
          kind: "post_log",
          postId: 4,
          ledger: l2,
        });
        expect(p4.status).toBe("live");
        const used = (broadcastTx.mock.calls[0][0] as Transaction).inputs.map((i) =>
          i.sourceTransaction?.id("hex")
        );
        expect(used).toEqual([(p2 as { txid: string }).txid]);
      } finally {
        c2.close();
      }
    } finally {
      c1.close();
      for (const s of ["", "-wal", "-shm"]) fs.rmSync(file + s, { force: true });
    }
  });
});

describe("ARC txStatus counters (LOG-ONLY, F1 evidence)", () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    __resetArcStatusForTests();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("a first-send success is counted under server_send/first; outcome unchanged (live + recorded)", async () => {
    addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue({ status: "success", txid: "", message: "STORED undefined" });

    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    expect(r).toMatchObject({ success: true, isFree: true });
    expect(count("SELECT COUNT(*) AS c FROM bootboard WHERE post_id = ?", postId)).toBe(1);

    const s = arcStatusSnapshot();
    expect(s.bySource.server_send).toEqual({ STORED: 1 });
    expect(s.serverSendByAttempt.first).toEqual({ STORED: 1 });
    expect(s.bySource.boot_confirm).toEqual({});
    expect(log).toHaveBeenCalledWith("OpenCook ARC status: server_send STORED (first)");
    expect(JSON.stringify(s)).not.toContain(SERVER_ADDR);
  });

  it("orphan then success in place → inplace_resend; held then resolver success → resolver_resend", async () => {
    addFunding(50_000);
    addFunding(40_000);
    const p1 = insertPost();
    broadcastTx.mockResolvedValueOnce(ORPHAN).mockResolvedValueOnce(SUCCESS);
    const r1 = await executeBoot(db, p1, BOOSTER, "anon_boost");
    expect(r1).toMatchObject({ success: true });

    const p2 = insertPost();
    broadcastTx.mockReset();
    broadcastTx.mockResolvedValue(ORPHAN); // first + 1 in-place retry, both held
    const r2 = await executeBoot(db, p2, BOOSTER_2, "anon_boost2");
    expect(r2).toMatchObject({ indeterminate: true });
    expect(arcStatusSnapshot().serverSendByAttempt.first).toEqual({});

    broadcastTx.mockResolvedValue(SUCCESS);
    await resolveServerSends(db);
    expect(ledger().get(r2.txid as string)?.state).toBe("confirmed");

    const s = arcStatusSnapshot();
    expect(s.bySource.server_send).toEqual({ SEEN_ON_NETWORK: 2 });
    expect(s.serverSendByAttempt).toEqual({
      first: {},
      inplace_resend: { SEEN_ON_NETWORK: 1 },
      resolver_resend: { SEEN_ON_NETWORK: 1 },
    });
    expect(s.recent.map((o) => o.attempt)).toEqual(["inplace_resend", "resolver_resend"]);
  });

  it("non-success answers (orphan, already-known, timeout) are never counted", async () => {
    addFunding(50_000);
    const postId = insertPost();
    broadcastTx.mockResolvedValue(ORPHAN);
    const r = await executeBoot(db, postId, BOOSTER, "anon_boost");
    broadcastTx.mockResolvedValue(ALREADY_KNOWN);
    await resolveServerSends(db);
    expect(ledger().get(r.txid as string)?.state).toBe("confirmed");
    expect(arcStatusSnapshot().bySource.server_send).toEqual({});
    expect(arcStatusSnapshot().recent).toEqual([]);
  });
});
