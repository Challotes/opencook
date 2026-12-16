import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:"; // never touch a real DB file
});

const logPostOnChain = vi.fn();
vi.mock("./onchain", () => ({
  logPostOnChain: (...args: unknown[]) => logPostOnChain(...args),
}));

import { sweepOrphans } from "./anchor-sweep";
import { serverLedgerFor } from "./server-ledger";

/** logPostOnChain mock that anchors like the real one does on a live send. */
function anchorsAs(txid: string) {
  logPostOnChain.mockImplementation(async (...args: unknown[]) => {
    const [postId, , db] = args as [number, unknown, Database.Database];
    db.prepare("UPDATE posts SET tx_id = ? WHERE id = ? AND tx_id IS NULL").run(txid, postId);
    return { status: "live", txid };
  });
}

function makeDb() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    author_name TEXT NOT NULL,
    signature TEXT,
    pubkey TEXT,
    content_id TEXT,
    tx_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  return db;
}

describe("sweepOrphans", () => {
  beforeEach(() => {
    logPostOnChain.mockReset();
  });

  it("anchors an un-anchored post old enough to have finished its inline attempt", async () => {
    const db = makeDb();
    db.prepare(
      "INSERT INTO posts (content, author_name, signature, pubkey, created_at) VALUES (?,?,?,?, datetime('now','-5 minutes'))"
    ).run("hello", "anon_aaaa", "sig", "pk");
    anchorsAs("txid_abc");

    await sweepOrphans(db as unknown as ReturnType<typeof Database>);

    expect(logPostOnChain).toHaveBeenCalledTimes(1);
    expect(logPostOnChain.mock.calls[0][0]).toBe(1); // the post id (one tx per post)
    const row = db.prepare("SELECT tx_id FROM posts WHERE id = 1").get() as {
      tx_id: string | null;
    };
    expect(row.tx_id).toBe("txid_abc");
  });

  it("does NOT sweep a too-fresh post (its inline attempt may still be running)", async () => {
    const db = makeDb();
    db.prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)").run(
      "fresh",
      "anon_bbbb",
      "sig",
      "pk"
    ); // created_at = now → inside the 90s min-age window

    await sweepOrphans(db as unknown as ReturnType<typeof Database>);

    expect(logPostOnChain).not.toHaveBeenCalled();
    const row = db.prepare("SELECT tx_id FROM posts WHERE id = 1").get() as {
      tx_id: string | null;
    };
    expect(row.tx_id).toBeNull();
  });

  it("leaves the post pending (NULL) on broadcast failure — never gives up", async () => {
    const db = makeDb();
    db.prepare(
      "INSERT INTO posts (content, author_name, signature, pubkey, created_at) VALUES (?,?,?,?, datetime('now','-5 minutes'))"
    ).run("retry", "anon_cccc", "sig", "pk");
    logPostOnChain.mockResolvedValue({ status: "not_sent", reason: "insufficient_funds" });

    await sweepOrphans(db as unknown as ReturnType<typeof Database>);

    const row = db.prepare("SELECT tx_id FROM posts WHERE id = 1").get() as {
      tx_id: string | null;
    };
    expect(row.tx_id).toBeNull(); // still queued for a later sweep
  });

  it("never sweeps a post whose payment is unresolved in the send ledger (the resolver owns it)", async () => {
    const db = makeDb();
    // Filler (anchored) so the target is post 2 — the sweep's in-memory backoff
    // map is module state and an earlier test backed post 1 off.
    db.prepare("INSERT INTO posts (content, author_name, tx_id) VALUES ('x','anon_x','t')").run();
    db.prepare(
      "INSERT INTO posts (content, author_name, signature, pubkey, created_at) VALUES (?,?,?,?, datetime('now','-5 minutes'))"
    ).run("held", "anon_dddd", "sig", "pk");
    const ledger = serverLedgerFor(db as unknown as ReturnType<typeof Database>);
    ledger.tx(() =>
      ledger.core.add({
        txid: "a".repeat(64),
        rawTx: "00",
        address: "1Server",
        inputs: [],
        kind: "post_log",
        postId: 2,
        state: "held",
      })
    );
    anchorsAs("txid_dup");

    await sweepOrphans(db as unknown as ReturnType<typeof Database>);
    expect(logPostOnChain).not.toHaveBeenCalled();

    // Once that payment is final (e.g. definitively rejected) the sweep owns the post again.
    ledger.setState("a".repeat(64), "rejected");
    await sweepOrphans(db as unknown as ReturnType<typeof Database>);
    expect(logPostOnChain).toHaveBeenCalledTimes(1);
  });
});
