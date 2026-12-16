/** SQLite EntryStore + ServerLedger (Batch C step C1). */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
// Never touch a real database file from unit tests.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:";
});

import type { SendEntry } from "./send-ledger";
import { LedgerConflictError, ServerLedger, SqliteEntryStore } from "./server-ledger";

const H = (c: string) => c.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
let now = 10 * DAY;
const clock = () => now;

function entry(txid: string, over: Partial<SendEntry> = {}): SendEntry {
  return {
    txid,
    rawTx: "0100",
    ef: "0100beef",
    address: "1Server",
    inputs: [{ txid: H("f"), vout: 1 }],
    change: { txid, vout: 2, satoshis: 4_000 },
    kind: "free_boot",
    postId: 7,
    actor: "1Booster",
    meta: '{"payouts":[]}',
    spendSats: 1_200,
    createdAt: now,
    lastSentAt: now,
    state: "pending",
    ...over,
  };
}

const tmpFiles: string[] = [];
const openDbs: Database.Database[] = [];
function fileDb(file: string): Database.Database {
  const d = new Database(file);
  openDbs.push(d);
  return d;
}
function tmpDbPath(): string {
  const p = path.join(os.tmpdir(), `oc-ledger-${Date.now()}-${Math.random()}.db`);
  tmpFiles.push(p);
  return p;
}
afterEach(() => {
  now = 10 * DAY;
  for (const d of openDbs.splice(0)) d.close();
  for (const p of tmpFiles.splice(0)) {
    for (const s of ["", "-wal", "-shm"]) fs.rmSync(p + s, { force: true });
  }
});

describe("SqliteEntryStore", () => {
  it("round-trips every field", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    const e = entry(H("a"), {
      nextSendAt: now + 5,
      sendFailures: 2,
      keepInputsReserved: true,
      unrecorded: true,
      hadNonAnswer: true,
      note: "n",
    });
    l.tx(() => l.core.add(e));
    expect(l.get(H("a"))).toEqual(e);
  });

  it("immutable columns cannot change through save", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => l.core.add(entry(H("a"))));
    l.update(H("a"), { rawTx: "ff", meta: "{}", actor: "1Evil", state: "held" });
    const got = l.get(H("a"));
    expect(got?.rawTx).toBe("0100");
    expect(got?.meta).toBe('{"payouts":[]}');
    expect(got?.actor).toBe("1Booster");
    expect(got?.state).toBe("held");
  });

  it("add is idempotent on txid; a raw duplicate INSERT throws, never overwrites", () => {
    const db = new Database(":memory:");
    const l = new ServerLedger(db, clock);
    l.tx(() => l.core.add(entry(H("a"))));
    const again = l.tx(() => l.core.add(entry(H("a"), { rawTx: "ff" })));
    expect(again.rawTx).toBe("0100");
    const store = new SqliteEntryStore(db, clock); // no load → no snapshot
    expect(() => store.save([entry(H("a"), { rawTx: "ff" })])).toThrow();
    expect(l.get(H("a"))?.rawTx).toBe("0100");
  });

  it("finals older than 24h are invisible; unresolved entries always load", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => l.core.add(entry(H("a"), { state: "confirmed" })));
    l.tx(() => l.core.add(entry(H("b"), { state: "held", inputs: [{ txid: H("e"), vout: 0 }] })));
    now += 2 * DAY;
    const ids = l.all().map((e) => e.txid);
    expect(ids).toEqual([H("b")]);
  });

  it("save never deletes", () => {
    const db = new Database(":memory:");
    const l = new ServerLedger(db, clock);
    l.tx(() => l.core.add(entry(H("a"))));
    const store = new SqliteEntryStore(db, clock);
    l.tx(() => {
      store.load();
      store.save([]);
    });
    expect(l.get(H("a"))).toBeDefined();
  });

  it("a lost update from another connection throws instead of overwriting", () => {
    const file = tmpDbPath();
    const a = new ServerLedger(fileDb(file), clock);
    const b = new ServerLedger(fileDb(file), clock);
    a.tx(() => a.core.add(entry(H("a"))));
    const storeA = new SqliteEntryStore(a.db, clock);
    const loaded = storeA.load(); // A reads rev 0 (outside a txn on purpose)
    b.setState(H("a"), "live"); // B commits a change first
    loaded[0].state = "held";
    expect(() => a.tx(() => storeA.save(loaded))).toThrow(LedgerConflictError);
    expect(b.get(H("a"))?.state).toBe("live");
  });
});

describe("ledger core over SQLite", () => {
  it("reservedOutpoints + spendableChange (never the change of a held entry)", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => {
      l.core.add(entry(H("a"), { state: "live", inputs: [{ txid: H("1"), vout: 0 }] }));
      l.core.add(entry(H("b"), { state: "held", inputs: [{ txid: H("2"), vout: 0 }] }));
      l.core.add(entry(H("c"), { state: "released", inputs: [{ txid: H("3"), vout: 0 }] }));
    });
    const r = l.reservedOutpoints();
    expect(r.has(`${H("1")}:0`)).toBe(true);
    expect(r.has(`${H("2")}:0`)).toBe(true);
    expect(r.has(`${H("3")}:0`)).toBe(false);
    const change = l.spendableChange("1Server").map((c) => c.txid);
    expect(change).toEqual([H("a")]);
  });

  it("expire(attempted) releases only attempted entries past 24h", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => {
      l.core.add(entry(H("a"), { state: "held" }));
      l.core.add(entry(H("b"), { state: "held", inputs: [{ txid: H("e"), vout: 0 }] }));
    });
    now += DAY + 1;
    expect(l.expire(new Set([H("a")]))).toEqual([H("a")]);
    expect(l.get(H("a"))?.state).toBe("released");
    expect(l.get(H("b"))?.state).toBe("held");
  });

  it("deleteOldFinals removes only final rows past retention", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => {
      l.core.add(entry(H("a"), { state: "confirmed" }));
      l.core.add(entry(H("b"), { state: "held", inputs: [{ txid: H("e"), vout: 0 }] }));
    });
    now += 8 * DAY;
    expect(l.deleteOldFinals()).toBe(1);
    expect(l.get(H("b"))).toBeDefined();
  });

  it("adds the `acked` column to a table created before it existed (N1 migration)", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE server_sends (txid TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL,
      post_id INTEGER, actor TEXT, address TEXT NOT NULL, raw_tx TEXT NOT NULL, ef TEXT,
      inputs_json TEXT NOT NULL, change_vout INTEGER, change_sats INTEGER,
      spend_sats INTEGER NOT NULL DEFAULT 0, meta_json TEXT, created_at INTEGER NOT NULL,
      last_sent_at INTEGER NOT NULL, next_send_at INTEGER, send_failures INTEGER NOT NULL DEFAULT 0,
      keep_inputs_reserved INTEGER NOT NULL DEFAULT 0, unrecorded INTEGER NOT NULL DEFAULT 0,
      had_non_answer INTEGER NOT NULL DEFAULT 0, note TEXT, rev INTEGER NOT NULL DEFAULT 0)`);
    const l = new ServerLedger(db, clock);
    const cols = db.prepare("PRAGMA table_info(server_sends)").all() as { name: string }[];
    expect(cols.some((c) => c.name === "acked")).toBe(true);
    l.tx(() => l.core.add(entry(H("a"))));
    expect(l.get(H("a"))?.state).toBe("pending");
    new ServerLedger(db, clock); // idempotent
  });

  it("deleteOldFinals never deletes an unrecorded row (L1)", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => l.core.add(entry(H("a"), { state: "confirmed", unrecorded: true })));
    now += 8 * DAY;
    expect(l.deleteOldFinals()).toBe(0);
    const n = l.db.prepare("SELECT COUNT(*) AS c FROM server_sends").get() as { c: number };
    expect(n.c).toBe(1);
  });

  it("apply() inside its IMMEDIATE txn: confirmed → stale 461 stays confirmed (F2)", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => l.core.add(entry(H("a"), { state: "confirmed" })));
    l.apply(entry(H("a")), {
      outcome: "rejected",
      byteIntrinsic: true,
      code: "461",
      description: "",
      competingTxs: [],
    });
    expect(l.get(H("a"))?.state).toBe("confirmed");
    expect(l.reservedOutpoints().has(`${H("f")}:1`)).toBe(true);
  });

  it("health counts split released free boosts from released post logs; >2h is stuckLong", () => {
    const l = new ServerLedger(new Database(":memory:"), clock);
    l.tx(() => {
      l.core.add(entry(H("a"), { kind: "post_log", state: "released", inputs: [] }));
    });
    let h = l.healthCounts();
    expect(h).toMatchObject({ releasedLast24h: 1, releasedFreeBoostLast24h: 0, stuckLong: false });
    l.tx(() => {
      l.core.add(entry(H("b"), { state: "released", inputs: [{ txid: H("2"), vout: 0 }] }));
      l.core.add(entry(H("c"), { state: "held", inputs: [{ txid: H("3"), vout: 0 }] }));
    });
    h = l.healthCounts();
    expect(h).toMatchObject({ releasedLast24h: 2, releasedFreeBoostLast24h: 1 });
    now += 2 * 60 * 60 * 1000 + 1;
    expect(l.healthCounts().stuckLong).toBe(true);
  });
});
