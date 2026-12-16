/**
 * ARC synchronous-txStatus counters — LOG-ONLY observability, the F1 evidence
 * step (DECISIONS "ARC txStatus counters (F1 evidence step)"). Remove once F1
 * (only SEEN_ON_NETWORK / ACCEPTED_BY_NETWORK / MINED count as live) ships.
 *
 * Today `classifyBroadcast` labels every SDK success `live`, whatever ARC's
 * txStatus was (STORED, ANNOUNCED_TO_NETWORK, SEEN_ON_NETWORK, …). Before
 * changing that we record what ARC actually answers on live traffic:
 *
 *   server_send   the server wallet's broadcasts (free boosts + post logs):
 *                 `first` send, `inplace_resend` (sendWithOrphanResend re-sent
 *                 the same tx while held), `resolver_resend` (server-resolver).
 *   boot_confirm  the boot-confirm route's ARC re-broadcast (plain hex).
 *
 * Success results only. A success with no parseable status token counts as
 * "UNKNOWN" (note: ARC also has a real txStatus named UNKNOWN; the two are
 * merged here). Process-wide via processGlobal (two Turbopack runtimes).
 *
 * Contract: NEVER throws and returns nothing — callers' return values and
 * control flow are unchanged. Exposes no txids, addresses or secrets.
 */

import { arcTxStatus, type ClassifiedBroadcast } from "./broadcast-outcome";
import { processGlobal } from "./process-global";

export type ArcStatusSource = "server_send" | "boot_confirm";
export type ArcSendAttempt = "first" | "inplace_resend" | "resolver_resend";

export interface ArcStatusObservation {
  source: ArcStatusSource;
  status: string;
  ts: number;
  attempt?: ArcSendAttempt;
}

export interface ArcStatusSnapshot {
  /** Process start (ms since epoch) — counting covers this process's lifetime. */
  since: number;
  bySource: Record<ArcStatusSource, Record<string, number>>;
  /** server_send split by attempt kind (sums to bySource.server_send). */
  serverSendByAttempt: Record<ArcSendAttempt, Record<string, number>>;
  /** Last RECENT_MAX observations, oldest first. */
  recent: ArcStatusObservation[];
}

export const RECENT_MAX = 20;
/** Bound on distinct status keys per bucket; overflow counts as "OTHER". */
const MAX_KEYS = 32;

interface State {
  since: number;
  bySource: Record<ArcStatusSource, Record<string, number>>;
  serverSendByAttempt: Record<ArcSendAttempt, Record<string, number>>;
  recent: ArcStatusObservation[];
}

function processStartMs(): number {
  try {
    if (typeof process !== "undefined" && typeof process.uptime === "function") {
      return Math.round(Date.now() - process.uptime() * 1000);
    }
  } catch {
    // fall through
  }
  return Date.now();
}

function fresh(since: number): State {
  return {
    since,
    bySource: { server_send: {}, boot_confirm: {} },
    serverSendByAttempt: { first: {}, inplace_resend: {}, resolver_resend: {} },
    recent: [],
  };
}

function state(): State {
  return processGlobal("arcStatusStats", () => fresh(processStartMs()));
}

function bump(bucket: Record<string, number>, status: string): void {
  const key = status in bucket || Object.keys(bucket).length < MAX_KEYS ? status : "OTHER";
  bucket[key] = (bucket[key] ?? 0) + 1;
}

function observe(source: ArcStatusSource, status: string, attempt?: ArcSendAttempt): void {
  const s = state();
  bump(s.bySource[source], status);
  if (source === "server_send" && attempt) bump(s.serverSendByAttempt[attempt], status);
  // Rounded to the minute: /api/health may be public, so no exact send timing.
  const obs: ArcStatusObservation = {
    source,
    status,
    ts: Math.floor(Date.now() / 60_000) * 60_000,
  };
  if (attempt) obs.attempt = attempt;
  s.recent.push(obs);
  if (s.recent.length > RECENT_MAX) s.recent.splice(0, s.recent.length - RECENT_MAX);
  console.log(`OpenCook ARC status: ${source} ${status}${attempt ? ` (${attempt})` : ""}`);
}

/**
 * Record a RAW broadcast result (SDK BroadcastResponse/Failure). Only a
 * success is counted. Never throws.
 */
export function recordArcResult(
  source: ArcStatusSource,
  result: unknown,
  attempt?: ArcSendAttempt
): void {
  try {
    const r = result as { status?: unknown } | null;
    if (!r || typeof r !== "object" || String(r.status).toLowerCase() !== "success") return;
    observe(source, arcTxStatus(result) ?? "UNKNOWN", attempt);
  } catch {
    // observability must never affect the send path
  }
}

/**
 * Record from a CLASSIFIED result, for call sites that only see the
 * classification (the shared send-flow returns it, not the raw result).
 * `classifyBroadcast` returns `live` only for an SDK success (step 2) that is
 * not an orphan, and for an SDK success `description` is the SDK `message`
 * ("<txStatus> <extraInfo>"). So `live` ⇔ success here, and the status token
 * is read from `description`. Never throws.
 */
export function recordArcClassified(
  source: ArcStatusSource,
  c: ClassifiedBroadcast,
  attempt?: ArcSendAttempt
): void {
  try {
    if (!c || c.outcome !== "live") return;
    recordArcResult(source, { status: "success", message: c.description }, attempt);
  } catch {
    // observability must never affect the send path
  }
}

/** Deep copy of the counters (safe to cache). Never throws. */
export function arcStatusSnapshot(): ArcStatusSnapshot {
  try {
    const s = state();
    return {
      since: s.since,
      bySource: {
        server_send: { ...s.bySource.server_send },
        boot_confirm: { ...s.bySource.boot_confirm },
      },
      serverSendByAttempt: {
        first: { ...s.serverSendByAttempt.first },
        inplace_resend: { ...s.serverSendByAttempt.inplace_resend },
        resolver_resend: { ...s.serverSendByAttempt.resolver_resend },
      },
      recent: s.recent.map((o) => ({ ...o })),
    };
  } catch {
    const e = fresh(0);
    return { ...e };
  }
}

/** Test seam: zero the counters (since = now). */
export function __resetArcStatusForTests(): void {
  const s = state();
  const f = fresh(Date.now());
  s.since = f.since;
  s.bySource = f.bySource;
  s.serverSendByAttempt = f.serverSendByAttempt;
  s.recent = f.recent;
}
