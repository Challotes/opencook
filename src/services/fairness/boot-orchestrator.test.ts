import { PrivateKey } from "@bsv/sdk";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:"; // never touch a real DB file
});

import { serverLedgerFor } from "@/services/bsv/server-ledger";
import {
  getBalance,
  getServerAddress,
  isServerSpendDisabled,
  type SendPaymentRequest,
  type SendPaymentResult,
  sendPayment,
} from "@/services/bsv/wallet";
import { executeBoot, recordFreeBoot } from "./boot-orchestrator";
import { getBootPrice, getBootPriceForUser } from "./pricing";
import { _clearWeightsCache } from "./weights";

// The server wallet is mocked; the fake `sendPayment` below runs the caller's
// `commit` inside the REAL ledger-insert transaction exactly like the real one
// (so the grant consume, H3 and recording are exercised on the real DB).
// calculateSplit + calculateWeights stay real.
vi.mock("@/services/bsv/wallet");
vi.mock("./pricing");

const FREE_LIMIT = 15;

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, author_name TEXT NOT NULL,
    signature TEXT, pubkey TEXT, content_id TEXT, tx_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  db.exec(`CREATE TABLE bootboard (
    id INTEGER PRIMARY KEY AUTOINCREMENT, post_id INTEGER NOT NULL, boosted_by TEXT NOT NULL,
    booted_at TEXT NOT NULL DEFAULT (datetime('now')), held_until TEXT, boosted_by_name TEXT,
    is_free INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE boot_grants (
    pubkey TEXT PRIMARY KEY, free_boots_used INTEGER NOT NULL DEFAULT 0, total_boots INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, boot_event_id INTEGER NOT NULL, recipient_pubkey TEXT NOT NULL,
    recipient_address TEXT NOT NULL, amount_sats INTEGER NOT NULL, payout_type TEXT NOT NULL, txid TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  return db;
}

type DB = InstanceType<typeof Database>;

function grant(db: DB, addr: string): { free_boots_used: number; total_boots: number } {
  const row = db
    .prepare("SELECT free_boots_used, total_boots FROM boot_grants WHERE pubkey = ?")
    .get(addr) as { free_boots_used: number; total_boots: number } | undefined;
  return row ?? { free_boots_used: 0, total_boots: 0 };
}

const count = (db: DB, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

const TXID = "a".repeat(64);

/**
 * Fake sendPayment: "build" (fixed txid), then the real IMMEDIATE ledger-insert
 * transaction with the caller's commit, then the given outcome.
 */
function fakeSend(
  outcome: "live" | "pending" | "rejected" | "not_sent_before_commit",
  hook?: { usedAtInsert?: (db: DB) => void; db?: DB }
) {
  vi.mocked(sendPayment).mockImplementation(
    async (req: SendPaymentRequest): Promise<SendPaymentResult> => {
      if (outcome === "not_sent_before_commit") {
        return { status: "not_sent", reason: "source_unavailable" };
      }
      const ledger = req.ledger;
      if (!ledger) throw new Error("executeBoot must pass its ledger");
      let refused: { reason: string; txid?: string } | null = null;
      ledger.tx(() => {
        const v = req.commit ? req.commit(TXID) : { ok: true as const };
        if (!v.ok) {
          refused = v;
          return;
        }
        if (hook?.db) hook.usedAtInsert?.(hook.db);
        ledger.core.add({
          txid: TXID,
          rawTx: "00",
          address: "1Server",
          inputs: [{ txid: "f".repeat(64), vout: 0 }],
          kind: req.kind,
          postId: req.postId,
          actor: req.actor,
          meta: req.meta,
        });
      });
      if (refused) {
        const r = refused as { reason: string; txid?: string };
        return { status: "not_sent", reason: "commit_refused", detail: r.reason, txid: r.txid };
      }
      if (outcome === "live") {
        ledger.setState(TXID, "live");
        return { status: "live", txid: TXID };
      }
      if (outcome === "pending") {
        ledger.setState(TXID, "held");
        return { status: "pending", txid: TXID, outcome: "held" };
      }
      ledger.setState(TXID, "rejected");
      return { status: "rejected", txid: TXID, detail: "461 invalid" };
    }
  );
}

describe("executeBoot — grant consumed in the ledger-insert transaction (Batch C)", () => {
  let db: DB;
  const creatorPubkey = PrivateKey.fromRandom().toPublicKey().toString();
  const platformAddress = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
  const booter = PrivateKey.fromRandom().toPublicKey().toAddress().toString();

  beforeEach(() => {
    vi.clearAllMocks();
    _clearWeightsCache();
    db = createTestDb();
    db.prepare("INSERT INTO posts (content, author_name, pubkey) VALUES (?, ?, ?)").run(
      "hello",
      "anon_creator",
      creatorPubkey
    );
    vi.mocked(getServerAddress).mockReturnValue(platformAddress);
    vi.mocked(getBootPrice).mockReturnValue(1000);
    vi.mocked(getBalance).mockResolvedValue(1_000_000);
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    vi.mocked(getBootPriceForUser).mockImplementation((database, addr) => {
      const used = grant(database as DB, addr).free_boots_used;
      const isFree = used < FREE_LIMIT;
      return { price: isFree ? 0 : 1000, isFree, freeRemaining: Math.max(0, FREE_LIMIT - used) };
    });
  });

  it("live: grant consumed exactly once, inside the insert txn; boost recorded; entry confirmed", async () => {
    let usedAtInsert = -1;
    fakeSend("live", {
      db,
      usedAtInsert: (d) => (usedAtInsert = grant(d, booter).free_boots_used),
    });

    const result = await executeBoot(db, 1, booter, "anon_booter");

    expect(result).toMatchObject({ success: true, isFree: true, txid: TXID });
    expect(usedAtInsert).toBe(1); // consumed before the entry was inserted, same txn
    expect(grant(db, booter)).toEqual({ free_boots_used: 1, total_boots: 1 });
    expect(count(db, "bootboard")).toBe(1);
    expect(count(db, "payouts")).toBeGreaterThan(0);
    expect(serverLedgerFor(db).get(TXID)?.state).toBe("confirmed");
    const req = vi.mocked(sendPayment).mock.calls[0][0];
    expect(req).toMatchObject({ kind: "free_boot", postId: 1, actor: booter });
  });

  it("refuses when the server wallet is unconfigured — nothing sent, no grant (Finding 4)", async () => {
    vi.mocked(getServerAddress).mockReturnValue(null);
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result.error).toBe("SERVER_WALLET_UNCONFIGURED");
    expect(sendPayment).not.toHaveBeenCalled();
    expect(grant(db, booter)).toEqual({ free_boots_used: 0, total_boots: 0 });
    expect(count(db, "bootboard")).toBe(0);
  });

  it("rejected (definitive) → error; grant stays consumed (no refund); nothing recorded", async () => {
    fakeSend("rejected");
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result.success).toBe(false);
    expect(result.indeterminate).toBeUndefined();
    expect(grant(db, booter).free_boots_used).toBe(1);
    expect(count(db, "bootboard")).toBe(0);
  });

  it("pending (held / timeout) → indeterminate + txid; grant consumed; nothing recorded yet", async () => {
    fakeSend("pending");
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({ success: false, indeterminate: true, isFree: true, txid: TXID });
    expect(grant(db, booter)).toEqual({ free_boots_used: 1, total_boots: 0 });
    expect(count(db, "bootboard")).toBe(0);
  });

  it("failure BEFORE the insert (source tx unavailable) → no grant consumed", async () => {
    fakeSend("not_sent_before_commit");
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result.success).toBe(false);
    expect(result.isFree).toBe(true);
    expect(grant(db, booter).free_boots_used).toBe(0);
  });

  it("grant exhausted inside commit → FREE_GRANT_EXHAUSTED (paid), nothing in the ledger", async () => {
    db.prepare(
      "INSERT INTO boot_grants (pubkey, free_boots_used, total_boots) VALUES (?, ?, 0)"
    ).run(booter, FREE_LIMIT);
    // The bootPost-time read still said free (race).
    vi.mocked(getBootPriceForUser).mockReturnValue({ price: 0, isFree: true, freeRemaining: 0 });
    fakeSend("live");
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({ success: false, isFree: false, error: "FREE_GRANT_EXHAUSTED" });
    expect(grant(db, booter).free_boots_used).toBe(FREE_LIMIT);
    expect(serverLedgerFor(db).all()).toHaveLength(0);
  });

  it("not free any more at executeBoot time → paid, the server wallet never pays", async () => {
    vi.mocked(getBootPriceForUser).mockReturnValue({
      price: 1000,
      isFree: false,
      freeRemaining: 0,
    });
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({ isFree: false, error: "FREE_GRANT_EXHAUSTED" });
    expect(sendPayment).not.toHaveBeenCalled();
  });

  it("wallet unreadable (WoC still busy after retries → balance 0) → paid, nothing sent, no grant", async () => {
    vi.mocked(getBalance).mockResolvedValue(0);
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({ isFree: false, error: "SERVER_WALLET_LOW" });
    expect(sendPayment).not.toHaveBeenCalled();
    expect(grant(db, booter).free_boots_used).toBe(0);
  });

  it("kill-switch → paid, nothing sent, no grant (Build C)", async () => {
    vi.mocked(isServerSpendDisabled).mockReturnValue(true);
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({ isFree: false, error: "SERVER_SPEND_DISABLED" });
    expect(sendPayment).not.toHaveBeenCalled();
    expect(grant(db, booter).free_boots_used).toBe(0);
  });

  it("H3: an unresolved free boost of the same post+booster → refused inside commit, no grant", async () => {
    const ledger = serverLedgerFor(db);
    ledger.tx(() =>
      ledger.core.add({
        txid: "b".repeat(64),
        rawTx: "00",
        address: "1Server",
        inputs: [{ txid: "e".repeat(64), vout: 0 }],
        kind: "free_boot",
        postId: 1,
        actor: booter,
        state: "held",
      })
    );
    fakeSend("live");
    const result = await executeBoot(db, 1, booter, "anon_booter");
    expect(result).toMatchObject({
      indeterminate: true,
      alreadyConfirming: true,
      txid: "b".repeat(64),
    });
    expect(grant(db, booter).free_boots_used).toBe(0);
    expect(ledger.get(TXID)).toBeUndefined();
  });
});

describe("recordFreeBoot — one implementation, idempotent, H4", () => {
  let db: DB;
  const booter = "1BooterAddressForRecordTests";

  function liveEntry(txid: string, createdAt: number) {
    const ledger = serverLedgerFor(db);
    ledger.tx(() =>
      ledger.core.add({
        txid,
        rawTx: "00",
        address: "1Server",
        inputs: [{ txid: txid.replace(/./, "9"), vout: 0 }],
        kind: "free_boot",
        postId: 1,
        actor: booter,
        meta: JSON.stringify({
          booterName: "anon_late",
          price: 1000,
          recipients: 1,
          payouts: [
            {
              recipient_pubkey: "platform",
              recipient_address: `1Platform${txid.slice(0, 4)}`,
              amount_sats: 1000,
              payout_type: "platform",
            },
          ],
        }),
        createdAt,
        state: "live",
      })
    );
  }

  beforeEach(() => {
    db = createTestDb();
    db.prepare("INSERT INTO posts (content, author_name, pubkey) VALUES ('p','a','pk')").run();
    db.prepare("INSERT INTO posts (content, author_name, pubkey) VALUES ('q','b','pk2')").run();
  });

  it("no newer holder → becomes the holder (dated by created_at); previous holder closed", () => {
    db.prepare(
      "INSERT INTO bootboard (post_id, boosted_by, booted_at) VALUES (2, 'x', '2026-12-16 09:00:00')"
    ).run();
    liveEntry("c".repeat(64), Date.parse("2026-12-16T10:00:00Z"));
    expect(recordFreeBoot(db, "c".repeat(64))).toBe(true);
    const rows = db
      .prepare("SELECT post_id, booted_at, held_until FROM bootboard ORDER BY id")
      .all();
    expect(rows).toEqual([
      { post_id: 2, booted_at: "2026-12-16 09:00:00", held_until: "2026-12-16 10:00:00" },
      { post_id: 1, booted_at: "2026-12-16 10:00:00", held_until: null },
    ]);
    expect(serverLedgerFor(db).get("c".repeat(64))?.state).toBe("confirmed");
    expect(grant(db, booter).total_boots).toBe(1);
  });

  it("H4: a NEWER holder exists → inserted as closed history; the newer holder keeps the spot", () => {
    db.prepare(
      "INSERT INTO bootboard (post_id, boosted_by, booted_at) VALUES (2, 'paid', '2026-12-16 10:05:00')"
    ).run();
    liveEntry("d".repeat(64), Date.parse("2026-12-16T10:00:00Z")); // signed earlier, recorded late
    expect(recordFreeBoot(db, "d".repeat(64))).toBe(true);
    const current = db
      .prepare("SELECT post_id, boosted_by FROM bootboard WHERE held_until IS NULL")
      .all();
    expect(current).toEqual([{ post_id: 2, boosted_by: "paid" }]);
    const late = db
      .prepare("SELECT booted_at, held_until, is_free FROM bootboard WHERE post_id = 1")
      .get();
    expect(late).toEqual({
      booted_at: "2026-12-16 10:00:00",
      held_until: "2026-12-16 10:05:00",
      is_free: 1,
    });
  });

  it("a payment signed with duplicate-address payout rows (old format) still records: one row, summed", () => {
    const txid = "f".repeat(64);
    const ledger = serverLedgerFor(db);
    ledger.tx(() =>
      ledger.core.add({
        txid,
        rawTx: "00",
        address: "1Server",
        inputs: [{ txid: "9".repeat(64), vout: 0 }],
        kind: "free_boot",
        postId: 1,
        actor: booter,
        meta: JSON.stringify({
          booterName: "anon_dup",
          price: 1000,
          recipients: 2,
          payouts: [
            {
              recipient_pubkey: "pk",
              recipient_address: "1Same",
              amount_sats: 300,
              payout_type: "pool_share",
            },
            {
              recipient_pubkey: "PK",
              recipient_address: "1Same",
              amount_sats: 200,
              payout_type: "pool_share",
            },
            {
              recipient_pubkey: "platform",
              recipient_address: "1Plat",
              amount_sats: 50,
              payout_type: "platform",
            },
          ],
        }),
        createdAt: Date.now(),
        state: "live",
      })
    );
    expect(recordFreeBoot(db, txid)).toBe(true);
    expect(
      db
        .prepare("SELECT recipient_address, amount_sats FROM payouts WHERE txid = ? ORDER BY id")
        .all(txid)
    ).toEqual([
      { recipient_address: "1Same", amount_sats: 500 },
      { recipient_address: "1Plat", amount_sats: 50 },
    ]);
    expect(ledger.get(txid)?.state).toBe("confirmed");
  });

  it("idempotent; a no-op unless live", () => {
    liveEntry("e".repeat(64), Date.now());
    expect(recordFreeBoot(db, "e".repeat(64))).toBe(true);
    expect(recordFreeBoot(db, "e".repeat(64))).toBe(false);
    expect(count(db, "bootboard")).toBe(1);
    expect(count(db, "payouts")).toBe(1);
    expect(recordFreeBoot(db, "0".repeat(64))).toBe(false);
  });
});
