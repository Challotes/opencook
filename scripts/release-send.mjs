/**
 * Operator tool: inspect / release a stuck SERVER payment in the send ledger
 * (`server_sends`, Batch C — DECISIONS "Server wallet adopts the send ledger").
 *
 * Why it exists: a held/pending server payment keeps its coins reserved until
 * it goes live or hits the 24h bound — and the 24h bound only fires after a
 * REAL network answer. If ARC answers a stuck tx with something that is not an
 * answer (a generic 4xx, an outage) forever, its coin stays reserved forever
 * ("the wedge"). This tool lets the operator release ONE such entry by hand.
 *
 * Safe by default:
 *   - DRY RUN unless `--release` is given (opens the DB read-only).
 *   - Releasing needs an explicit `--txid <txid>` AND `--release`.
 *   - Refuses `live` / `confirmed` entries (the network has it — releasing its
 *     coins would let a new payment spend them twice) and already-final ones.
 *   - Reads no key material; needs only DATABASE_PATH.
 *
 * BEFORE releasing: look the txid up on a block explorer. Release ONLY if it is
 * in no block and no mempool. A released free boost is never recorded (the
 * booster keeps the boost they lost; no grant refund); a released post log is
 * re-anchored by the anchor sweep with a new tx.
 *
 * Acknowledging an alarm: /api/health pages (503) for a free boost that was
 * released or left unrecorded in the last 24h. Once the operator has looked at
 * it, `--ack <txid> --apply` marks that row acknowledged and the critical
 * issue clears (the informational counts keep it). An operator release sets
 * the ack itself (you don't page yourself).
 *
 * Usage (POSIX shell, e.g. `railway run` / a container shell):
 *   DATABASE_PATH=/data/local.db node scripts/release-send.mjs
 *   DATABASE_PATH=/data/local.db node scripts/release-send.mjs --txid <txid>
 *   DATABASE_PATH=/data/local.db node scripts/release-send.mjs --txid <txid> --release
 *   DATABASE_PATH=/data/local.db node scripts/release-send.mjs --ack <txid>           (dry run)
 *   DATABASE_PATH=/data/local.db node scripts/release-send.mjs --ack <txid> --apply
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const UNRESOLVED = ["pending", "held", "live"];
const RELEASABLE = ["pending", "held"];

/** Unresolved entries, oldest first (no raw tx bytes). */
export function listUnresolved(db) {
  return db
    .prepare(
      `SELECT txid, kind, state, post_id, created_at, last_sent_at, send_failures, note
       FROM server_sends WHERE state IN (${UNRESOLVED.map(() => "?").join(",")})
       ORDER BY created_at ASC`
    )
    .all(...UNRESOLVED);
}

/**
 * Release one entry (or, with apply=false, say what would happen).
 * @returns {{ ok: boolean, released: boolean, message: string, entry?: object }}
 */
export function releaseSend(db, txid, { apply = false, now = Date.now() } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(txid ?? "")) {
    return { ok: false, released: false, message: "a 64-hex --txid is required" };
  }
  const entry = db
    .prepare("SELECT txid, kind, state, post_id, created_at, note FROM server_sends WHERE txid = ?")
    .get(txid.toLowerCase());
  if (!entry) return { ok: false, released: false, message: `no ledger entry ${txid}` };
  if (entry.state === "live" || entry.state === "confirmed") {
    return {
      ok: false,
      released: false,
      entry,
      message: `REFUSED: ${txid} is ${entry.state} — the network accepted it; its coins are spent. Never release it.`,
    };
  }
  if (!RELEASABLE.includes(entry.state)) {
    return {
      ok: false,
      released: false,
      entry,
      message: `REFUSED: ${txid} is already final (${entry.state}).`,
    };
  }
  if (!apply) {
    return {
      ok: true,
      released: false,
      entry,
      message: `DRY RUN: would release ${entry.kind} ${txid} (state ${entry.state}, post ${entry.post_id}). Re-run with --release to do it.`,
    };
  }
  // Conditional on the state we checked: if the resolver moved it meanwhile
  // (e.g. it just went live), nothing is changed.
  const r = db
    .prepare(
      `UPDATE server_sends
       SET state = 'released', last_sent_at = ?, rev = rev + 1, acked = 1,
           note = ?
       WHERE txid = ? AND state IN ('pending','held')`
    )
    .run(now, `operator release ${new Date(now).toISOString()}`, entry.txid);
  if (r.changes !== 1) {
    return {
      ok: false,
      released: false,
      entry,
      message: `REFUSED: ${txid} changed state while releasing — re-run to see its current state.`,
    };
  }
  return {
    ok: true,
    released: true,
    entry,
    message: `released ${entry.kind} ${txid}: its inputs are free for new payments.`,
  };
}

const FINAL = ["confirmed", "rejected", "released"];

/**
 * Acknowledge the health alarm for one FINAL entry (released / unrecorded), or
 * with apply=false say what would happen. Refuses unresolved entries (they are
 * still being worked on — nothing to acknowledge yet).
 * @returns {{ ok: boolean, acked: boolean, message: string, entry?: object }}
 */
export function ackSend(db, txid, { apply = false } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(txid ?? "")) {
    return { ok: false, acked: false, message: "a 64-hex txid is required: --ack <txid>" };
  }
  const entry = db
    .prepare(
      "SELECT txid, kind, state, post_id, unrecorded, acked, note FROM server_sends WHERE txid = ?"
    )
    .get(txid.toLowerCase());
  if (!entry) return { ok: false, acked: false, message: `no ledger entry ${txid}` };
  if (!FINAL.includes(entry.state)) {
    return {
      ok: false,
      acked: false,
      entry,
      message: `REFUSED: ${txid} is ${entry.state} (unresolved) — nothing to acknowledge yet.`,
    };
  }
  if (entry.acked) {
    return { ok: true, acked: true, entry, message: `${txid} is already acknowledged.` };
  }
  if (!apply) {
    return {
      ok: true,
      acked: false,
      entry,
      message: `DRY RUN: would acknowledge ${entry.kind} ${txid} (state ${entry.state}${entry.unrecorded ? ", unrecorded" : ""}). Re-run with --apply to do it.`,
    };
  }
  db.prepare("UPDATE server_sends SET acked = 1, rev = rev + 1 WHERE txid = ?").run(entry.txid);
  return {
    ok: true,
    acked: true,
    entry,
    message: `acknowledged ${entry.kind} ${txid}: its health alarm is cleared.`,
  };
}

function main(argv) {
  const args = argv.slice(2);
  const ackIdx = args.indexOf("--ack");
  if (ackIdx >= 0) return mainAck(args[ackIdx + 1], args.includes("--apply"));
  const txidIdx = args.indexOf("--txid");
  const txid = txidIdx >= 0 ? args[txidIdx + 1] : undefined;
  const apply = args.includes("--release");
  const file = process.env.DATABASE_PATH || path.join(process.cwd(), "local.db");
  if (apply && !txid) {
    console.error("--release needs --txid <txid> (one entry at a time).");
    return 2;
  }
  let db;
  try {
    db = new Database(file, { readonly: !apply, fileMustExist: true });
    // The app may hold the write lock briefly — wait instead of failing.
    db.pragma("busy_timeout = 5000");
  } catch (e) {
    console.error(`cannot open ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'server_sends'")
      .get();
    if (!hasTable) {
      console.error("no server_sends table in this database (pre-Batch-C build?) — nothing to do");
      return 1;
    }
    if (!txid) {
      const rows = listUnresolved(db);
      const t = Date.now();
      console.log(`${rows.length} unresolved server payment(s):`);
      for (const r of rows) {
        const ageMin = Math.round((t - r.created_at) / 60_000);
        console.log(
          `  ${r.txid}  ${r.kind}  ${r.state}  post=${r.post_id}  age=${ageMin}min  resends=${r.send_failures}  ${r.note ?? ""}`
        );
      }
      console.log("Release one: --txid <txid> --release (after checking a block explorer).");
      return 0;
    }
    const res = releaseSend(db, txid, { apply });
    (res.ok ? console.log : console.error)(res.message);
    return res.ok ? 0 : 1;
  } finally {
    db.close();
  }
}

function openDb(writable) {
  const file = process.env.DATABASE_PATH || path.join(process.cwd(), "local.db");
  const db = new Database(file, { readonly: !writable, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  return db;
}

function mainAck(txid, apply) {
  let db;
  try {
    db = openDb(apply);
  } catch (e) {
    console.error(`cannot open the database: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  try {
    const res = ackSend(db, txid, { apply });
    (res.ok ? console.log : console.error)(res.message);
    return res.ok ? 0 : 1;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
