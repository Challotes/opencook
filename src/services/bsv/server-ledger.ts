/**
 * The server wallet's send ledger (Batch C): the shared `SendLedger` core over
 * a SQLite `EntryStore` (table `server_sends`, lib/server-sends-schema.ts).
 *
 * Same rule as the browser (DECISIONS "Send ledger: a signed payment owns its
 * coins; never rebuild, resend the same tx"): every signed server payment is
 * written here BEFORE it is broadcast; its inputs stay reserved until it
 * resolves; held / indeterminate payments are re-sent byte-identically by the
 * server resolver; only the change of network-accepted entries is chained on.
 *
 * Cross-process safety (a redeploy can briefly overlap two processes on one
 * volume): every core call runs inside ONE `BEGIN IMMEDIATE` transaction
 * (`ServerLedger.tx`), so a read-modify-write can't interleave with another
 * process's write; and every UPDATE is conditional on the row's `rev` as read,
 * so a lost update throws (rolling the transaction back) instead of silently
 * overwriting. The in-process wallet mutex does not span processes; these do.
 * The `.immediate()` is load-bearing: a deferred transaction takes no write
 * lock until its first write, so two processes could both read "coin free".
 */

import type BetterSqlite3 from "better-sqlite3";
import type { ClassifiedBroadcast } from "@/lib/broadcast-outcome";
import { db as defaultDb } from "@/lib/db";
import { ensureServerSendsTable } from "@/lib/server-sends-schema";
import { type AppliedOutcome, applyOutcome } from "./send-flow";
import {
  type EntryStore,
  isUnresolved,
  type Outpoint,
  SEND_EXPIRY_MS,
  type SendEntry,
  SendLedger,
} from "./send-ledger";

type DB = BetterSqlite3.Database;

/** Finals older than this are invisible to the core (replaces core.prune()). */
export const SERVER_LOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Final rows older than this are physically deleted by the resolver. */
export const SERVER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface Row {
  txid: string;
  kind: string;
  state: string;
  post_id: number | null;
  actor: string | null;
  address: string;
  raw_tx: string;
  ef: string | null;
  inputs_json: string;
  change_vout: number | null;
  change_sats: number | null;
  spend_sats: number;
  meta_json: string | null;
  created_at: number;
  last_sent_at: number;
  next_send_at: number | null;
  send_failures: number;
  keep_inputs_reserved: number;
  unrecorded: number;
  had_non_answer: number;
  note: string | null;
  rev: number;
}

/** Thrown when a row changed under us (another process). Rolls the txn back. */
export class LedgerConflictError extends Error {
  constructor(txid: string) {
    super(`server_sends row ${txid} changed concurrently`);
    this.name = "LedgerConflictError";
  }
}

function rowToEntry(r: Row): SendEntry {
  const e: SendEntry = {
    txid: r.txid,
    rawTx: r.raw_tx,
    address: r.address,
    inputs: JSON.parse(r.inputs_json) as Outpoint[],
    kind: r.kind as SendEntry["kind"],
    createdAt: r.created_at,
    lastSentAt: r.last_sent_at,
    state: r.state as SendEntry["state"],
  };
  if (r.ef) e.ef = r.ef;
  if (r.change_vout !== null && r.change_sats !== null && r.change_sats > 0) {
    e.change = { txid: r.txid, vout: r.change_vout, satoshis: r.change_sats };
  }
  if (r.post_id !== null) e.postId = r.post_id;
  if (r.actor !== null) e.actor = r.actor;
  if (r.meta_json !== null) e.meta = r.meta_json;
  if (r.next_send_at !== null) e.nextSendAt = r.next_send_at;
  if (r.send_failures) e.sendFailures = r.send_failures;
  if (r.spend_sats) e.spendSats = r.spend_sats;
  if (r.keep_inputs_reserved) e.keepInputsReserved = true;
  if (r.unrecorded) e.unrecorded = true;
  if (r.had_non_answer) e.hadNonAnswer = true;
  if (r.note !== null) e.note = r.note;
  return e;
}

/** The mutable columns, as the store compares them. */
function mutableOf(e: SendEntry) {
  return {
    state: e.state,
    last_sent_at: e.lastSentAt,
    next_send_at: e.nextSendAt ?? null,
    send_failures: e.sendFailures ?? 0,
    keep_inputs_reserved: e.keepInputsReserved ? 1 : 0,
    unrecorded: e.unrecorded ? 1 : 0,
    had_non_answer: e.hadNonAnswer ? 1 : 0,
    note: e.note ?? null,
  };
}

/**
 * SQLite EntryStore. `load()` returns every unresolved entry plus finals from
 * the last 24h (older finals are invisible to the core — this replaces the
 * browser's prune; the server never calls core.prune()). `save()` INSERTs
 * entries it has not loaded (a duplicate txid throws, never overwrites) and
 * UPDATEs only the mutable columns of changed ones, conditional on `rev`.
 * It NEVER deletes. Must run inside a transaction (ServerLedger.tx).
 */
export class SqliteEntryStore implements EntryStore {
  /** txid → { rev, mutable-columns JSON } as of the last load/save. */
  private snapshot = new Map<string, { rev: number; sig: string }>();

  constructor(
    private readonly db: DB,
    private readonly now: () => number
  ) {}

  load(): SendEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM server_sends
         WHERE state IN ('pending','held','live')
            OR MAX(created_at, last_sent_at) >= ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(this.now() - SERVER_LOAD_WINDOW_MS) as Row[];
    this.snapshot.clear();
    const out: SendEntry[] = [];
    for (const r of rows) {
      const e = rowToEntry(r);
      this.snapshot.set(e.txid, { rev: r.rev, sig: JSON.stringify(mutableOf(e)) });
      out.push(e);
    }
    return out;
  }

  save(entries: SendEntry[]): void {
    const insert = this.db.prepare(
      `INSERT INTO server_sends (txid, kind, state, post_id, actor, address, raw_tx, ef,
         inputs_json, change_vout, change_sats, spend_sats, meta_json, created_at, last_sent_at,
         next_send_at, send_failures, keep_inputs_reserved, unrecorded, had_non_answer, note)
       VALUES (@txid, @kind, @state, @post_id, @actor, @address, @raw_tx, @ef, @inputs_json,
         @change_vout, @change_sats, @spend_sats, @meta_json, @created_at, @last_sent_at,
         @next_send_at, @send_failures, @keep_inputs_reserved, @unrecorded, @had_non_answer, @note)`
    );
    const update = this.db.prepare(
      `UPDATE server_sends SET state = @state, last_sent_at = @last_sent_at,
         next_send_at = @next_send_at, send_failures = @send_failures,
         keep_inputs_reserved = @keep_inputs_reserved, unrecorded = @unrecorded,
         had_non_answer = @had_non_answer, note = @note, rev = rev + 1
       WHERE txid = @txid AND rev = @rev`
    );
    for (const e of entries) {
      const m = mutableOf(e);
      const sig = JSON.stringify(m);
      const prev = this.snapshot.get(e.txid);
      if (!prev) {
        insert.run({
          txid: e.txid,
          kind: e.kind,
          post_id: e.postId ?? null,
          actor: e.actor ?? null,
          address: e.address,
          raw_tx: e.rawTx,
          ef: e.ef ?? null,
          inputs_json: JSON.stringify(e.inputs.map((i) => ({ txid: i.txid, vout: i.vout }))),
          change_vout: e.change ? e.change.vout : null,
          change_sats: e.change ? e.change.satoshis : null,
          spend_sats: e.spendSats ?? 0,
          meta_json: e.meta ?? null,
          created_at: e.createdAt,
          ...m,
        });
        this.snapshot.set(e.txid, { rev: 0, sig });
      } else if (prev.sig !== sig) {
        const r = update.run({ txid: e.txid, rev: prev.rev, ...m });
        if (r.changes !== 1) throw new LedgerConflictError(e.txid);
        this.snapshot.set(e.txid, { rev: prev.rev + 1, sig });
      }
    }
  }
}

/** Server hooks for the shared outcome rules: every server kind is recorded. */
const SERVER_HOOKS = { needsRecord: () => true } as const;

export class ServerLedger {
  readonly core: SendLedger;

  constructor(
    readonly db: DB,
    private readonly now: () => number = () => Date.now()
  ) {
    ensureServerSendsTable(db);
    this.core = new SendLedger(new SqliteEntryStore(db, now), now);
  }

  /**
   * Run `fn` in ONE `BEGIN IMMEDIATE` transaction (already inside one → just
   * run it; better-sqlite3 transactions are synchronous). `fn` must be sync.
   */
  tx<T>(fn: () => T): T {
    if (this.db.inTransaction) return fn();
    return this.db.transaction(fn).immediate();
  }

  get(txid: string): SendEntry | undefined {
    return this.tx(() => this.core.get(txid));
  }

  all(): SendEntry[] {
    return this.tx(() => this.core.all());
  }

  unresolved(): SendEntry[] {
    return this.tx(() => this.core.unresolved());
  }

  reservedOutpoints(): Set<string> {
    return this.tx(() => this.core.reservedOutpoints());
  }

  spendableChange(address: string) {
    return this.tx(() => this.core.spendableChange(address));
  }

  update(txid: string, patch: Partial<SendEntry>): SendEntry | undefined {
    return this.tx(() => this.core.update(txid, patch));
  }

  setState(txid: string, state: SendEntry["state"], patch: Partial<SendEntry> = {}) {
    return this.tx(() => this.core.setState(txid, state, patch));
  }

  /** Apply a classified broadcast (shared rules, send-flow.ts) atomically. */
  apply(entry: SendEntry, c: ClassifiedBroadcast): AppliedOutcome {
    return this.tx(() => applyOutcome(this.core, entry, c, { ...SERVER_HOOKS, now: this.now }));
  }

  /**
   * 24h bound (attempted entries only — same rule as the browser). An entry
   * that changes is stamped `lastSentAt = now` (when it went final), so it stays
   * visible for the 24h final window (health counts, competitor lookups).
   */
  expire(attempted: ReadonlySet<string>): string[] {
    return this.tx(() => {
      const changed = this.core.expire(attempted);
      // Direct SQL: once final and >24h old the row is outside the core's load
      // window, so core.update could not see it. last_sent_at is mutable.
      const stamp = this.db.prepare(
        "UPDATE server_sends SET last_sent_at = ?, rev = rev + 1 WHERE txid = ?"
      );
      for (const txid of changed) stamp.run(this.now(), txid);
      return changed;
    });
  }

  /** The unresolved free boost for (post, booster), if any (pending/held/live). */
  unresolvedFreeBoot(postId: number, actor: string): SendEntry | undefined {
    return this.tx(() =>
      this.core
        .all()
        .find(
          (e) =>
            e.kind === "free_boot" && e.postId === postId && e.actor === actor && isUnresolved(e)
        )
    );
  }

  /** The unresolved post-log payment for a post, if any. */
  unresolvedPostLog(postId: number): SendEntry | undefined {
    return this.tx(() =>
      this.core.all().find((e) => e.kind === "post_log" && e.postId === postId && isUnresolved(e))
    );
  }

  /** Physically delete FINAL rows older than the retention window. Never touches unresolved rows. */
  deleteOldFinals(): number {
    const r = this.db
      .prepare(
        `DELETE FROM server_sends
         WHERE state IN ('confirmed','rejected','released')
           AND unrecorded = 0
           AND MAX(created_at, last_sent_at) < ?`
      )
      .run(this.now() - SERVER_RETENTION_MS);
    return r.changes;
  }

  /** Counts for /api/health (no txids, addresses or actors). */
  healthCounts(): {
    pending: number;
    held: number;
    liveUnrecorded: number;
    oldestUnresolvedSec: number;
    stuck: boolean;
    stuckLong: boolean;
    releasedLast24h: number;
    releasedFreeBoostLast24h: number;
    unrecordedLast24h: number;
    /** CRITICAL basis: free boosts released in 24h, not yet acked by the operator. */
    releasedFreeBoostUnacked: number;
    /** CRITICAL basis: free boosts live-but-unrecorded in 24h, not yet acked. */
    unrecordedFreeBoostUnacked: number;
  } {
    const t = this.now();
    const by = this.db
      .prepare(
        `SELECT state, COUNT(*) AS n, MIN(created_at) AS oldest FROM server_sends
         WHERE state IN ('pending','held','live') GROUP BY state`
      )
      .all() as Array<{ state: string; n: number; oldest: number }>;
    const get = (s: string) => by.find((r) => r.state === s);
    const oldest = Math.min(...by.map((r) => r.oldest), t);
    const finals = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN state = 'released' THEN 1 ELSE 0 END) AS released,
           SUM(CASE WHEN state = 'released' AND kind = 'free_boot' THEN 1 ELSE 0 END) AS released_free,
           SUM(CASE WHEN unrecorded = 1 THEN 1 ELSE 0 END) AS unrecorded,
           SUM(CASE WHEN state = 'released' AND kind = 'free_boot' AND acked = 0
                    THEN 1 ELSE 0 END) AS released_free_unacked,
           SUM(CASE WHEN unrecorded = 1 AND kind = 'free_boot' AND acked = 0
                    THEN 1 ELSE 0 END) AS unrecorded_free_unacked
         FROM server_sends WHERE last_sent_at >= ? AND state IN ('released','confirmed')`
      )
      .get(t - SEND_EXPIRY_MS) as {
      released: number | null;
      released_free: number | null;
      unrecorded: number | null;
      released_free_unacked: number | null;
      unrecorded_free_unacked: number | null;
    };
    const STUCK_UNSENT_MS = 15 * 60_000;
    const STUCK_UNRECORDED_MS = 5 * 60_000;
    const STUCK_LONG_MS = 2 * 60 * 60_000;
    const unsentOldest = Math.min(get("pending")?.oldest ?? t, get("held")?.oldest ?? t);
    const liveOldest = get("live")?.oldest ?? t;
    return {
      pending: get("pending")?.n ?? 0,
      held: get("held")?.n ?? 0,
      liveUnrecorded: get("live")?.n ?? 0,
      oldestUnresolvedSec: Math.max(0, Math.floor((t - oldest) / 1000)),
      stuck: t - unsentOldest > STUCK_UNSENT_MS || t - liveOldest > STUCK_UNRECORDED_MS,
      stuckLong: t - oldest > STUCK_LONG_MS,
      releasedLast24h: finals.released ?? 0,
      releasedFreeBoostLast24h: finals.released_free ?? 0,
      unrecordedLast24h: finals.unrecorded ?? 0,
      releasedFreeBoostUnacked: finals.released_free_unacked ?? 0,
      unrecordedFreeBoostUnacked: finals.unrecorded_free_unacked ?? 0,
    };
  }
}

const _ledgers = new WeakMap<DB, ServerLedger>();
let _override: ServerLedger | null = null;

/** The ledger for a given database handle (one per handle). */
export function serverLedgerFor(db: DB): ServerLedger {
  if (_override && _override.db === db) return _override;
  let l = _ledgers.get(db);
  if (!l) {
    l = new ServerLedger(db);
    _ledgers.set(db, l);
  }
  return l;
}

/** The ledger over the app database. */
export function getServerLedger(): ServerLedger {
  return _override ?? serverLedgerFor(defaultDb);
}

/** Test seam: replace the default ledger (null resets). */
export function __setServerLedgerForTests(l: ServerLedger | null): void {
  _override = l;
}
