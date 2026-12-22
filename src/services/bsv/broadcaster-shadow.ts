/**
 * SERVER-ONLY. Broadcaster step 8, shadow mode: real-traffic evidence of how
 * the BSV Broadcaster answers OUR payments, before anything relies on it.
 * DECISIONS "Broadcaster: a switch with the BSV Broadcaster ready but off".
 *
 * After legacy ARC has ACCEPTED a server payment (post_log / free_boot), the
 * SAME signed tx (same bytes, same txid) is handed to the Broadcaster adapter
 * in the background and its answer is only COUNTED (shown on /api/health
 * `broadcasterShadow`). It can't double-pay (same tx), never touches the
 * ledger, is never awaited (never delays a send or holds the wallet mutex),
 * and can never throw into the caller or leave an unhandled rejection.
 *
 * OFF by default: env BSV_BROADCASTER_SHADOW = "1" / "true" turns it on
 * (restart to change). Skipped for a kind already sent through the
 * Broadcaster, for browser kinds, and for a tx without Extended Format (the
 * adapter would hand that back to ARC: a hidden second ARC send).
 *
 * Bounded: at most 3 in flight, a 25s hard cut-off each, a 10-minute pause
 * after any 429, a capped de-dup set. Stats are in memory (reset on deploy),
 * sanitized for a public endpoint: no txids, no addresses, no free text.
 */

import type { ClassifiedBroadcast } from "@/lib/broadcast-outcome";
import { processGlobal } from "@/lib/process-global";
import { activeProvider, MOVABLE_KINDS } from "./broadcast-provider";
import { broadcasterProvider } from "./broadcaster-provider";
import type { SendKind } from "./send-ledger";

type BsvTx = import("@bsv/sdk").Transaction;

const MAX_IN_FLIGHT = 3;
const ADAPTER_BUDGET_MS = 20_000;
const _timing = { hardCutoffMs: 25_000 };
const PAUSE_AFTER_429_MS = 10 * 60_000;
const RECENT_MAX = 20;
const MAX_KEYS = 32;
const DEDUP_MAX = 200;

export type ShadowBucket =
  | "live"
  | "provisional"
  | "indeterminate"
  | "held"
  | "rejected"
  | "conflict"
  | "already_known"
  | "error"
  | "timeout";

export interface ShadowObservation {
  /** Minute-rounded epoch ms. */
  at: number;
  kind: SendKind;
  outcome: ShadowBucket;
  code: string;
  /** Rounded to 100 ms. */
  ms: number;
}

export interface ShadowSnapshot {
  enabled: boolean;
  sent: number;
  inFlight: number;
  byOutcome: Partial<Record<ShadowBucket, number>>;
  byCode: Record<string, number>;
  skipped: { busy: number; dup: number; paused: number; noEf: number };
  rateLimited: number;
  /** ISO time shadowing resumes after a 429, else null. */
  pausedUntil: string | null;
  /** Average answer time of finished shadows, rounded to 100 ms. */
  avgMs: number | null;
  recent: ShadowObservation[];
}

interface State {
  sent: number;
  inFlight: number;
  done: number;
  msTotal: number;
  byOutcome: Partial<Record<ShadowBucket, number>>;
  byCode: Record<string, number>;
  skipped: { busy: number; dup: number; paused: number; noEf: number };
  rateLimited: number;
  pausedUntil: number;
  seen: Set<string>;
  seenOrder: string[];
  recent: ShadowObservation[];
}

function fresh(): State {
  return {
    sent: 0,
    inFlight: 0,
    done: 0,
    msTotal: 0,
    byOutcome: {},
    byCode: {},
    skipped: { busy: 0, dup: 0, paused: 0, noEf: 0 },
    rateLimited: 0,
    pausedUntil: 0,
    seen: new Set(),
    seenOrder: [],
    recent: [],
  };
}

const state = (): State => processGlobal("broadcasterShadow", fresh);

/** Test seams. */
export function __resetShadowForTests(): void {
  Object.assign(state(), fresh());
  _timing.hardCutoffMs = 25_000;
}
export function __setShadowTimingForTests(t: Partial<typeof _timing>): void {
  Object.assign(_timing, t);
}

export function isShadowEnabled(): boolean {
  const v = (process.env.BSV_BROADCASTER_SHADOW ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** Public-safe code token: A-Z0-9_ only, else OTHER. */
function safeCode(code: unknown): string {
  const c = String(code ?? "")
    .trim()
    .toUpperCase();
  return /^[A-Z0-9_]{1,32}$/.test(c) ? c : "OTHER";
}

function bump<K extends string>(bucket: Partial<Record<K, number>>, key: K): void {
  bucket[key] = (bucket[key] ?? 0) + 1;
}

function bumpCode(bucket: Record<string, number>, code: string): void {
  const key = code in bucket || Object.keys(bucket).length < MAX_KEYS ? code : "OTHER";
  bucket[key] = (bucket[key] ?? 0) + 1;
}

function remember(s: State, txid: string): void {
  s.seen.add(txid);
  s.seenOrder.push(txid);
  while (s.seenOrder.length > DEDUP_MAX) {
    const old = s.seenOrder.shift();
    if (old) s.seen.delete(old);
  }
}

function observe(s: State, kind: SendKind, outcome: ShadowBucket, code: string, ms: number): void {
  bump(s.byOutcome, outcome);
  bumpCode(s.byCode, code);
  s.done++;
  s.msTotal += ms;
  s.recent.push({
    at: Math.floor(Date.now() / 60_000) * 60_000,
    kind,
    outcome,
    code,
    ms: Math.round(ms / 100) * 100,
  });
  if (s.recent.length > RECENT_MAX) s.recent.splice(0, s.recent.length - RECENT_MAX);
}

function record(s: State, kind: SendKind, c: ClassifiedBroadcast, started: number): void {
  const outcome: ShadowBucket = c.provisional ? "provisional" : c.outcome;
  const code = safeCode(c.code);
  if (code === "429") {
    s.rateLimited++;
    s.pausedUntil = Date.now() + PAUSE_AFTER_429_MS;
  }
  observe(s, kind, outcome, code, Date.now() - started);
}

/**
 * Call right after legacy ARC answered a SERVER payment. Shadows it only when
 * enabled and ARC accepted it. Returns immediately; never throws.
 */
export function shadowAfterArcSuccess(tx: BsvTx, kind: SendKind, arcOutcome: string): void {
  try {
    if (!isShadowEnabled()) return;
    if (arcOutcome !== "live" && arcOutcome !== "already_known") return;
    if (!MOVABLE_KINDS.has(kind)) return; // server kinds only
    if (activeProvider(kind).name !== "arc") return; // already on the Broadcaster
    const s = state();
    if (Date.now() < s.pausedUntil) {
      s.skipped.paused++;
      return;
    }
    try {
      tx.toHexEF(); // no EF → the adapter would re-send via ARC; skip instead
    } catch {
      s.skipped.noEf++;
      return;
    }
    const txid = tx.id("hex") as string;
    if (s.seen.has(txid)) {
      s.skipped.dup++;
      return;
    }
    if (s.inFlight >= MAX_IN_FLIGHT) {
      s.skipped.busy++;
      return;
    }
    remember(s, txid);
    s.inFlight++;
    s.sent++;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cutoff = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), _timing.hardCutoffMs);
      // Never hold the process open for a log-only timer (shutdown / redeploy).
      (timer as { unref?: () => void }).unref?.();
    });
    const send = Promise.resolve().then(() =>
      broadcasterProvider.send(tx, { timeoutMs: ADAPTER_BUDGET_MS })
    );
    void Promise.race([send, cutoff])
      .then(
        (r) => {
          try {
            if (r === "timeout") observe(s, kind, "timeout", "TIMEOUT", Date.now() - started);
            else record(s, kind, r, started);
          } catch {
            /* stats only */
          }
        },
        () => {
          try {
            observe(s, kind, "error", "ERROR", Date.now() - started);
          } catch {
            /* stats only */
          }
        }
      )
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        s.inFlight = Math.max(0, s.inFlight - 1);
      });
    // The losing side of the race must never surface as unhandled.
    send.catch(() => {});
  } catch {
    // shadowing must never affect the send path
  }
}

/** For /api/health. Never throws. */
export function shadowSnapshot(): ShadowSnapshot {
  const s = state();
  return {
    enabled: isShadowEnabled(),
    sent: s.sent,
    inFlight: s.inFlight,
    byOutcome: { ...s.byOutcome },
    byCode: { ...s.byCode },
    skipped: { ...s.skipped },
    rateLimited: s.rateLimited,
    pausedUntil: s.pausedUntil > Date.now() ? new Date(s.pausedUntil).toISOString() : null,
    avgMs: s.done > 0 ? Math.round(s.msTotal / s.done / 100) * 100 : null,
    recent: s.recent.map((r) => ({ ...r })),
  };
}
