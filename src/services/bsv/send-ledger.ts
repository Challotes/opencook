/**
 * Send ledger — "a signed payment owns its coins; never rebuild, resend the
 * same tx" (DECISIONS.md, settled 2026-12-15).
 *
 * Every payment the browser signs (paid boost, consolidation) is written here
 * BEFORE it is broadcast. From that moment its inputs are RESERVED: no later
 * payment may select them, across reloads and tabs, until the entry resolves:
 *
 *   pending   written, broadcast not yet answered (or the tab died mid-send)
 *   held      ARC holds it as an orphan / we couldn't tell → resend the SAME tx
 *   live      the network has it (live / already_known) → record it, chain on it
 *   confirmed final: recorded by the server (or nothing to record); inputs stay
 *             reserved (they ARE spent) until the entry is pruned
 *   rejected  final: definitively refused → inputs released (unless the entry
 *             lost a conflict to a foreign tx: `keepInputsReserved`, the coin is
 *             spent elsewhere)
 *   released  final: never went live within 24h → inputs released (hard bound
 *             on any lockout)
 *
 * Only the change of a network-accepted entry (live / confirmed) is ever
 * offered for 0-conf chaining — NEVER the change of a pending/held tx (if that
 * tx later dies, a child spending its change dies with it).
 *
 * Storage-agnostic: the core talks to an `EntryStore` (load/save a list of
 * entries). The browser wraps a tiny string `LedgerStorage` (localStorage
 * adapter) in `jsonEntryStore`; the server wallet uses a SQLite store
 * (`server-ledger.ts`, Batch C). Every call re-reads storage, so another tab's
 * (or process's) writes are seen. Cross-tab read-modify-write is not locked in
 * the browser (residual risk, documented in DECISIONS); the server wraps every
 * core call in an IMMEDIATE SQLite transaction.
 */

export type SendState = "pending" | "held" | "live" | "confirmed" | "rejected" | "released";
/**
 * boot / consolidation: browser payments (client-boot.ts).
 * free_boot / post_log: server-wallet payments (wallet.ts, Batch C).
 */
export type SendKind = "boot" | "consolidation" | "free_boot" | "post_log";

const SEND_KINDS: ReadonlySet<string> = new Set(["boot", "consolidation", "free_boot", "post_log"]);

export interface Outpoint {
  txid: string;
  vout: number;
}

/** The exact `/api/boot-confirm` request body, incl. the booter's signature. */
export interface BootConfirmBody {
  postId: number;
  txid: string;
  rawTx: string;
  booterPubkey: string;
  signature: string;
  booterName: string;
}

export interface SendEntry {
  txid: string;
  /** Plain serialized tx (what boot-confirm verifies; source for 0-conf chaining). */
  rawTx: string;
  /**
   * Extended Format (BRC-30) hex of the same tx. Re-broadcasts send THIS so ARC
   * can validate the inputs even when the parent is still unknown to it (plain
   * hex would force ARC to look the parent up — exactly what fails while held).
   */
  ef?: string;
  /** Owner address (change goes back here). Scopes spendableChange per identity. */
  address: string;
  inputs: Outpoint[];
  change?: { txid: string; vout: number; satoshis: number };
  postId?: number;
  kind: SendKind;
  confirm?: BootConfirmBody;
  createdAt: number;
  lastSentAt: number;
  state: SendState;
  /** rejected because a FOREIGN tx spent the inputs — keep them out of selection. */
  keepInputsReserved?: boolean;
  /** live entry whose confirm could not be recorded (terminal 4xx / 24h). */
  unrecorded?: boolean;
  /**
   * Confirm backoff: the resolver does not re-POST boot-confirm before this
   * time (ms). Doubles from 60s to 30 min per unrecorded HTTP answer, so a
   * stuck entry costs a few POSTs an hour, not a few a minute.
   */
  nextConfirmAt?: number;
  /** Consecutive confirm POSTs answered without recording (drives the backoff). */
  confirmFailures?: number;
  /**
   * Set once ANY send of this tx got a non-answer (held / indeterminate /
   * timeout), or a send's answer was lost (tab died while `pending`). From then
   * on a time/policy-dependent rejection (465, 467–474) does NOT release the
   * inputs — the same bytes may already be live — the entry stays held until
   * the 24h bound. Byte-intrinsic rejections still release. (Phase 0, H2.)
   */
  hadNonAnswer?: boolean;
  note?: string;
  // ── Server-only fields (Batch C). The browser never sets them. ──
  /** Who the payment is for: the booster's address (free_boot). */
  actor?: string;
  /** Opaque JSON fixed at build time (free_boot: the exact payouts to record). */
  meta?: string;
  /** Resend backoff: the server resolver does not re-send before this time (ms). */
  nextSendAt?: number;
  /** Consecutive resends that did not resolve the entry (drives the backoff). */
  sendFailures?: number;
  /** Sats this payment moves out of the wallet (outputs to others + fee). */
  spendSats?: number;
}

export interface LedgerStorage {
  read(): string | null;
  write(value: string): void;
  /** Optional: keep unreadable text aside so it is never silently destroyed. */
  quarantine?(raw: string): void;
}

export const SEND_LEDGER_KEY = "opencook_send_ledger_v1";
/** Hard bound on how long an unresolved send may hold coins. */
export const SEND_EXPIRY_MS = 24 * 60 * 60 * 1000;
/** How long FINAL entries are kept (competitor lookups, reserved spent inputs). */
export const FINAL_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * After a conflict with a tx we DON'T know, the post stays blocked from "tap to
 * retry" this long. Why a cooldown (simplest safe option) rather than proving
 * the coin was spent by a confirmed foreign tx: that proof needs a spend
 * lookup WhatsOnChain lagged ~9 min on 2026-12-15, while the real danger — a
 * second tab whose payment we haven't seen yet, or ARC naming no competitor —
 * resolves within minutes (the other tab's ledger write lands BEFORE its
 * broadcast; our resolver re-checks every ~60s). The coin itself stays
 * reserved (`keepInputsReserved`) regardless, so a later retry can only use
 * OTHER coins, and only after this window.
 */
export const FOREIGN_CONFLICT_COOLDOWN_MS = 10 * 60 * 1000;
/** Max FINAL entries kept; unresolved entries are never evicted. */
export const MAX_FINAL_ENTRIES = 100;

const FINAL_STATES: ReadonlySet<SendState> = new Set(["confirmed", "rejected", "released"]);

export function outpointKey(txid: string, vout: number): string {
  return `${txid}:${vout}`;
}

export function isFinal(e: SendEntry): boolean {
  return FINAL_STATES.has(e.state);
}

/** Needs more work: resend (pending/held) or record (live). */
export function isUnresolved(e: SendEntry): boolean {
  return e.state === "pending" || e.state === "held" || e.state === "live";
}

function isValidEntry(e: unknown): e is SendEntry {
  if (!e || typeof e !== "object") return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.txid === "string" &&
    typeof o.rawTx === "string" &&
    typeof o.address === "string" &&
    Array.isArray(o.inputs) &&
    o.inputs.every(
      (i) =>
        i && typeof (i as Outpoint).txid === "string" && typeof (i as Outpoint).vout === "number"
    ) &&
    typeof o.kind === "string" &&
    SEND_KINDS.has(o.kind) &&
    typeof o.createdAt === "number" &&
    typeof o.lastSentAt === "number" &&
    typeof o.state === "string" &&
    ["pending", "held", "live", "confirmed", "rejected", "released"].includes(o.state as string)
  );
}

// ── Storage adapters ─────────────────────────────────────────

/**
 * Entry-level storage seam. `load()` must be a FRESH read on every call;
 * `save()` persists the given list. The JSON-string `LedgerStorage` is one
 * implementation (`jsonEntryStore`); the server's SQLite store is another.
 */
export interface EntryStore {
  load(): SendEntry[];
  save(entries: SendEntry[]): void;
}

function isEntryStore(s: LedgerStorage | EntryStore): s is EntryStore {
  return typeof (s as EntryStore).load === "function";
}

/**
 * Wrap a string storage (localStorage, memory) as an EntryStore. Stored bytes
 * stay `{ v: 1, entries }`. Corrupt JSON → empty, with the raw text kept aside
 * (never destroyed).
 */
export function jsonEntryStore(storage: LedgerStorage): EntryStore {
  const quarantine = (raw: string): void => {
    // Keep the unreadable text aside so a human can recover it; the ledger
    // continues empty rather than crashing every boost.
    try {
      storage.quarantine?.(raw);
    } catch {
      /* best effort */
    }
  };
  return {
    load(): SendEntry[] {
      const raw = storage.read();
      if (!raw) return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        quarantine(raw);
        return [];
      }
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { entries?: unknown }).entries)
          ? (parsed as { entries: unknown[] }).entries
          : null;
      if (!list) {
        quarantine(raw);
        return [];
      }
      // Keep every VALID entry even if some siblings are malformed.
      return list.filter(isValidEntry);
    },
    save(entries: SendEntry[]): void {
      storage.write(JSON.stringify({ v: 1, entries }));
    },
  };
}

export function memoryStorage(
  initial: string | null = null
): LedgerStorage & { value: string | null; quarantined: string | null } {
  const s = {
    value: initial,
    quarantined: null as string | null,
    read: () => s.value,
    write: (v: string) => {
      s.value = v;
    },
    quarantine: (raw: string) => {
      s.quarantined = raw;
    },
  };
  return s;
}

/**
 * localStorage adapter. Resolves `globalThis.localStorage` on EVERY call (no
 * caching) so tests can swap it and SSR never touches it. Throws on write if
 * storage is unavailable — the caller must NOT broadcast an unrecorded payment.
 */
export function localStorageAdapter(key: string = SEND_LEDGER_KEY): LedgerStorage {
  return {
    read() {
      try {
        return globalThis.localStorage?.getItem(key) ?? null;
      } catch {
        return null;
      }
    },
    write(value: string) {
      const ls = globalThis.localStorage;
      if (!ls) throw new Error("localStorage unavailable");
      ls.setItem(key, value);
    },
    quarantine(raw: string) {
      try {
        globalThis.localStorage?.setItem(`${key}_corrupt`, raw);
      } catch {
        /* best effort */
      }
    },
  };
}

// ── Ledger core ──────────────────────────────────────────────

export class SendLedger {
  private readonly store: EntryStore;

  constructor(
    storage: LedgerStorage | EntryStore,
    private readonly now: () => number = () => Date.now()
  ) {
    this.store = isEntryStore(storage) ? storage : jsonEntryStore(storage);
  }

  /** Fresh read. Corrupt JSON → empty, but the raw text is preserved aside (never destroyed). */
  all(): SendEntry[] {
    return this.store.load();
  }

  private save(entries: SendEntry[]): void {
    this.store.save(entries);
  }

  get(txid: string): SendEntry | undefined {
    return this.all().find((e) => e.txid === txid);
  }

  /**
   * Record a signed payment BEFORE broadcasting it. Throws if it can't be
   * persisted (caller must then NOT broadcast). Idempotent on txid.
   */
  add(
    entry: Omit<SendEntry, "createdAt" | "lastSentAt" | "state"> & Partial<SendEntry>
  ): SendEntry {
    const t = this.now();
    const full: SendEntry = {
      ...entry,
      createdAt: entry.createdAt ?? t,
      lastSentAt: entry.lastSentAt ?? t,
      state: entry.state ?? "pending",
    };
    const entries = this.all();
    const idx = entries.findIndex((e) => e.txid === full.txid);
    if (idx >= 0) return entries[idx];
    entries.push(full);
    try {
      this.save(entries);
    } catch (e) {
      // Maybe quota: prune finals and try once more; still failing → throw.
      this.save(this.pruned(entries));
      if (!this.get(full.txid)) throw e;
    }
    return full;
  }

  update(txid: string, patch: Partial<SendEntry>): SendEntry | undefined {
    const entries = this.all();
    const idx = entries.findIndex((e) => e.txid === txid);
    if (idx < 0) return undefined;
    entries[idx] = { ...entries[idx], ...patch, txid };
    this.save(entries);
    return entries[idx];
  }

  setState(txid: string, state: SendState, patch: Partial<SendEntry> = {}): SendEntry | undefined {
    return this.update(txid, { ...patch, state });
  }

  /**
   * Outpoints no new payment may spend: inputs of every pending/held/live/
   * confirmed entry (confirmed inputs ARE spent — WhatsOnChain may still list
   * them for minutes), plus rejected entries that lost to a foreign tx.
   */
  reservedOutpoints(): Set<string> {
    const out = new Set<string>();
    for (const e of this.all()) {
      const reserved =
        e.state === "pending" ||
        e.state === "held" ||
        e.state === "live" ||
        e.state === "confirmed" ||
        (e.state === "rejected" && e.keepInputsReserved === true);
      if (!reserved) continue;
      for (const i of e.inputs) out.add(outpointKey(i.txid, i.vout));
    }
    return out;
  }

  /**
   * Change outputs safe to chain on at 0-conf: change of network-accepted
   * entries (live / confirmed) only — NEVER of pending/held — and not already
   * consumed by another reserved entry.
   */
  spendableChange(
    address?: string
  ): Array<{ txid: string; vout: number; satoshis: number; rawTx: string }> {
    const entries = this.all();
    const reserved = this.reservedOutpoints();
    const out: Array<{ txid: string; vout: number; satoshis: number; rawTx: string }> = [];
    for (const e of entries) {
      if (!(e.state === "live" || e.state === "confirmed")) continue;
      if (!e.change || e.change.satoshis <= 0) continue;
      if (address && e.address !== address) continue;
      if (reserved.has(outpointKey(e.change.txid, e.change.vout))) continue;
      out.push({ ...e.change, rawTx: e.rawTx });
    }
    return out;
  }

  unresolved(): SendEntry[] {
    return this.all().filter(isUnresolved);
  }

  /** An unresolved send exists for this post → do NOT build another payment for it. */
  hasUnresolvedForPost(postId: number): boolean {
    return this.all().some((e) => e.postId === postId && isUnresolved(e));
  }

  /**
   * "Tap to retry" must not build a new payment for this post: an unresolved
   * send exists, OR a payment for it recently lost a conflict to an unknown tx
   * (FOREIGN_CONFLICT_COOLDOWN_MS).
   */
  isPostBlocked(postId: number): boolean {
    return this.blockingEntryForPost(postId) !== undefined;
  }

  /**
   * The entry that blocks this post (see isPostBlocked): an unresolved send if
   * any, else the most recent foreign-conflict loss still inside its cooldown.
   * Never a stale entry — the caller reports this txid as "the boost in flight".
   */
  blockingEntryForPost(postId: number): SendEntry | undefined {
    const t = this.now();
    const forPost = this.all()
      .filter((e) => e.postId === postId)
      .sort((a, b) => b.lastSentAt - a.lastSentAt);
    return (
      forPost.find(isUnresolved) ??
      forPost.find(
        (e) =>
          e.state === "rejected" &&
          e.keepInputsReserved === true &&
          t - e.lastSentAt < FOREIGN_CONFLICT_COOLDOWN_MS
      )
    );
  }

  /**
   * OTHER entries (pending / held / live / confirmed) that spend any of these
   * outpoints — i.e. our own payments competing for the same coin. Used when a
   * conflict answer carries no (matching) competingTxs.
   */
  sharingInputs(txid: string, inputs: Outpoint[]): SendEntry[] {
    const want = new Set(inputs.map((i) => outpointKey(i.txid, i.vout)));
    return this.all().filter(
      (e) =>
        e.txid !== txid &&
        (e.state === "pending" ||
          e.state === "held" ||
          e.state === "live" ||
          e.state === "confirmed") &&
        e.inputs.some((i) => want.has(outpointKey(i.txid, i.vout)))
    );
  }

  /** Entries whose txid is in `txids` (any state). */
  findAny(txids: string[]): SendEntry[] {
    const want = new Set(txids.map((t) => t.toLowerCase()));
    return this.all().filter((e) => want.has(e.txid.toLowerCase()));
  }

  /**
   * 24h hard bound. pending/held that never went live → released (inputs
   * freed). live that never got recorded → confirmed + unrecorded (its inputs
   * are spent on-chain, so they stay reserved until pruned).
   *
   * `attempted` (the resolver always passes it): only entries the CALLER just
   * re-sent / tried to confirm in this pass may expire. A user returning after
   * >24h must get one final re-send (held → maybe live) and one final confirm
   * POST (live → maybe recorded) before anything is released or written off as
   * unrecorded — expiring first would release a live payment's coins or
   * abandon a recordable boost. Without `attempted`, every old entry expires.
   * Returns the txids that changed.
   */
  expire(attempted?: ReadonlySet<string>): string[] {
    const t = this.now();
    const entries = this.all();
    const changed: string[] = [];
    for (const e of entries) {
      if (t - e.createdAt < SEND_EXPIRY_MS) continue;
      if (attempted && !attempted.has(e.txid)) continue;
      if (e.state === "pending" || e.state === "held") {
        e.state = "released";
        e.note = "expired: never went live within 24h";
        changed.push(e.txid);
      } else if (e.state === "live") {
        e.state = "confirmed";
        e.unrecorded = true;
        e.note = "expired: live but never recorded";
        changed.push(e.txid);
      }
    }
    if (changed.length > 0) this.save(entries);
    return changed;
  }

  private pruned(entries: SendEntry[]): SendEntry[] {
    const t = this.now();
    const unresolved = entries.filter((e) => !isFinal(e));
    const finals = entries
      .filter((e) => isFinal(e) && t - Math.max(e.createdAt, e.lastSentAt) < FINAL_RETENTION_MS)
      .sort((a, b) => b.lastSentAt - a.lastSentAt)
      .slice(0, MAX_FINAL_ENTRIES);
    // Preserve original order for stability.
    const keep = new Set([...unresolved, ...finals]);
    return entries.filter((e) => keep.has(e));
  }

  /** Drop old/excess FINAL entries. Never evicts an unresolved entry. */
  prune(): number {
    const entries = this.all();
    const kept = this.pruned(entries);
    if (kept.length !== entries.length) this.save(kept);
    return entries.length - kept.length;
  }
}

let _defaultLedger: SendLedger | null = null;

/** The browser's ledger (localStorage-backed). */
export function getSendLedger(): SendLedger {
  if (!_defaultLedger) _defaultLedger = new SendLedger(localStorageAdapter());
  return _defaultLedger;
}

/** Test seam: replace the default ledger (pass null to reset). */
export function __setSendLedgerForTests(ledger: SendLedger | null): void {
  _defaultLedger = ledger;
}
