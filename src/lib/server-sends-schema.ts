import type BetterSqlite3 from "better-sqlite3";

/**
 * `server_sends` — the server wallet's send ledger (DECISIONS "Server wallet
 * adopts the send ledger (Batch C)"). One row per SIGNED server payment (free
 * boost or post log), written BEFORE it is broadcast. Additive: no existing
 * table is touched, old code ignores it, never drop it on rollback.
 *
 * - Timestamps are INTEGER ms epochs (the ledger core compares ms numbers),
 *   unlike the rest of the schema's `datetime('now')` TEXT. Deliberate.
 * - No foreign key to `posts`: a ledger write must never fail for a reason
 *   unrelated to the payment (post existence is checked before building).
 * - `kind` has no CHECK constraint: a later kind needs no migration.
 * - Columns written once at insert and never updated: txid, kind, post_id,
 *   actor, address, raw_tx, ef, inputs_json, change_*, spend_sats, meta_json,
 *   created_at. The store's UPDATE lists only the mutable columns, so "a signed
 *   payment's bytes never change" is enforced by the SQL itself.
 * - `rev` is bumped on every UPDATE; updates are conditional on the rev the
 *   writer read (lost-update guard across processes, on top of IMMEDIATE
 *   transactions).
 *
 * Idempotent (`IF NOT EXISTS`), safe under the parallel `next build` workers
 * db.ts already guards with busy_timeout.
 */
export function ensureServerSendsTable(db: BetterSqlite3.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS server_sends (
      txid                 TEXT PRIMARY KEY,
      kind                 TEXT NOT NULL,
      state                TEXT NOT NULL,
      post_id              INTEGER,
      actor                TEXT,
      address              TEXT NOT NULL,
      raw_tx               TEXT NOT NULL,
      ef                   TEXT,
      inputs_json          TEXT NOT NULL,
      change_vout          INTEGER,
      change_sats          INTEGER,
      spend_sats           INTEGER NOT NULL DEFAULT 0,
      meta_json            TEXT,
      created_at           INTEGER NOT NULL,
      last_sent_at         INTEGER NOT NULL,
      next_send_at         INTEGER,
      send_failures        INTEGER NOT NULL DEFAULT 0,
      keep_inputs_reserved INTEGER NOT NULL DEFAULT 0,
      unrecorded           INTEGER NOT NULL DEFAULT 0,
      had_non_answer       INTEGER NOT NULL DEFAULT 0,
      note                 TEXT,
      rev                  INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_server_sends_state ON server_sends(state, last_sent_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_server_sends_ref ON server_sends(kind, post_id, actor)");
}
