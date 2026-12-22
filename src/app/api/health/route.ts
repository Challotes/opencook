import { type NextRequest, NextResponse } from "next/server";
import { type ArcStatusSnapshot, arcStatusSnapshot } from "@/lib/arc-status-stats";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { dailySpendStatus } from "@/lib/server-spend-budget";
import { pendingAnchorCount } from "@/services/bsv/anchor-sweep";
import { type ShadowSnapshot, shadowSnapshot } from "@/services/bsv/broadcaster-shadow";
import { serverBroadcastConfig } from "@/services/bsv/server-broadcast-config";
import { serverLedgerFor } from "@/services/bsv/server-ledger";
import { getServerAddress, getWalletBalances, isServerSpendDisabled } from "@/services/bsv/wallet";
import { FAIRNESS_CONFIG } from "@/services/fairness/config";

export const dynamic = "force-dynamic";

/**
 * Operational health snapshot (Phase 5 observability).
 *
 * Returns 200 when healthy and 503 when a CRITICAL condition is tripped, so a
 * plain status-code uptime monitor (e.g. UptimeRobot, free tier) can email the
 * operator on any non-200 — no Slack/Discord/email dependency in the app. Open
 * the URL directly to eyeball the snapshot.
 *
 * Exposes NO secrets: never the WIF, never the server ADDRESS (only
 * `addressConfigured`), never any per-user identity, and for the server send
 * ledger only COUNTS (no txids, addresses or actors). The balance read hits
 * WhatsOnChain, so the snapshot is cached 10s and the route is rate-limited.
 * Read-only: it never triggers the resolver.
 */

// Backlog above this = the durable anchor sweep is losing ground (it pulls 20
// per sweep). A persistently high count means posts aren't landing on-chain.
const ORPHAN_BACKLOG_ALERT = 25;
const CACHE_MS = 10_000;

interface HealthSnapshot {
  ok: boolean;
  ts: string;
  issues: string[];
  wallet: {
    /** What the wallet holds (WhatsOnChain, any height). Drives `wallet_low`. */
    balanceSats: number;
    /** What a new payment can use right now (confirmed coins + own live change). */
    spendableSats: number;
    low: boolean;
    spendDisabled: boolean;
    addressConfigured: boolean;
  };
  anchoring: { pendingCount: number; backlogHigh: boolean };
  /** Server send ledger (Batch C). `stuck` raises the NON-critical `sends_stuck`. */
  sends: {
    pending: number;
    held: number;
    liveUnrecorded: number;
    oldestUnresolvedSec: number;
    stuck: boolean;
    stuckLong: boolean;
    releasedLast24h: number;
    releasedFreeBoostLast24h: number;
    unrecordedLast24h: number;
    releasedFreeBoostUnacked: number;
    unrecordedFreeBoostUnacked: number;
  };
  dailySpend: {
    spentSats: number;
    limitSats: number;
    remainingSats: number;
    ceilingReached: boolean;
  };
  /**
   * LOG-ONLY (F1 evidence step): ARC's synchronous txStatus mix on SUCCESS
   * results since process start, per source (server_send / boot_confirm), plus
   * the last 20 observations. Raises NO issue and never affects `ok`. No txids
   * or addresses. Remove when F1 ships.
   */
  arcStatus: ArcStatusSnapshot;
  /**
   * Which service each kind of payment is sent through (broadcaster step 6,
   * env BSV_BROADCASTER_KINDS; unset = ARC for all). `invalid` = ignored tokens
   * (sanitized). Read from env, not from the live selection.
   */
  broadcaster: {
    kinds: Record<"post_log" | "free_boot" | "boot" | "consolidation", "arc" | "broadcaster">;
    invalid: string[];
  };
  /**
   * LOG-ONLY (broadcaster step 8, env BSV_BROADCASTER_SHADOW): how the BSV
   * Broadcaster answered the same server payments ARC accepted. Raises no
   * issue, never affects `ok`. No txids or addresses. Resets on deploy.
   */
  broadcasterShadow: ShadowSnapshot;
}

let cached: { snap: HealthSnapshot; at: number } | null = null;

async function buildSnapshot(): Promise<HealthSnapshot> {
  let balanceSats = 0;
  let spendableSats = 0;
  let balanceReadOk = true;
  try {
    // ⚠ The strict read is load-bearing, not a nicety. Without it a balance read
    // degrades to an empty UTXO set on any WhatsOnChain failure and returns 0
    // WITHOUT throwing — so a transient upstream blip arrives here as a
    // balance of zero with `balanceReadOk` still true, and reports `wallet_low`
    // (critical, pages the operator) instead of `balance_read_failed`
    // (non-critical). That misfired in production on the openbook fork
    // (2026-08-14) against a wallet holding ~667k sats and anchoring posts
    // normally. The failure mode that matters is the second one: an operator
    // taught to ignore this alarm will also ignore a genuinely empty wallet.
    const b = await getWalletBalances(); // strict: throws on a failed read
    balanceSats = b.totalSats;
    spendableSats = b.spendableSats;
  } catch {
    balanceReadOk = false; // transient WoC blip — surfaced as an issue, NOT critical
  }

  const spendDisabled = isServerSpendDisabled();
  const addressConfigured = getServerAddress() !== null;
  // Only claim "low" when we actually read the balance (a failed read isn't "low").
  const low = balanceReadOk && balanceSats < FAIRNESS_CONFIG.serverLowBalanceAlertSats;

  const pendingCount = pendingAnchorCount(db);
  const backlogHigh = pendingCount > ORPHAN_BACKLOG_ALERT;

  const sends = serverLedgerFor(db).healthCounts();

  const spend = dailySpendStatus();
  const ceilingReached = spend.remainingSats <= 0;

  const issues: string[] = [];
  if (low) issues.push("wallet_low");
  if (spendDisabled) issues.push("kill_switch_on");
  if (backlogHigh) issues.push("anchor_backlog_high");
  if (ceilingReached) issues.push("daily_spend_ceiling_reached");
  if (!addressConfigured) issues.push("no_server_wif");
  // CRITICAL: db.ts opens a throwaway in-memory DB when NEXT_PHASE is the build
  // phase. Serving requests with that set means NEXT_PHASE was mis-set at
  // runtime and every boost/grant/payout would vanish on restart.
  const dbInMemory = process.env.NEXT_PHASE === "phase-production-build";
  if (dbInMemory) issues.push("db_in_memory");
  if (!balanceReadOk) issues.push("balance_read_failed"); // non-critical (WoC blip)
  // Non-critical: a server payment has been unresolved > 15 min, or live but
  // unrecorded > 5 min. Usually clears itself (orphan parent confirms, next
  // block); persistent → see the runbook (LAUNCH_CHECKLIST "Server send ledger").
  if (sends.stuck) issues.push("sends_stuck");
  // CRITICAL (page the operator, audit F1): a payment that went live but could
  // not be recorded (contributors paid, no Bootboard/payout record), a free
  // boost released at the 24h bound (a booster lost a boost they were promised),
  // or anything unresolved for > 2h. A released post_log alone stays
  // non-critical — the sweep re-anchors it.
  // Only FREE BOOSTS page (a post log is re-anchored by the sweep — round-2
  // N2), and only rows the operator has not acked yet (`release-send.mjs
  // --ack`, round-2 N1) — so one alarm can be cleared and a later, different
  // alarm (e.g. wallet_low) still flips health back to 503 and emails. The raw
  // *Last24h counts (all kinds, acked included) stay as informational fields.
  const sendsUnrecorded = sends.unrecordedFreeBoostUnacked > 0;
  const sendsReleasedFree = sends.releasedFreeBoostUnacked > 0;
  if (sendsUnrecorded) issues.push("sends_unrecorded");
  if (sendsReleasedFree) issues.push("sends_released_free");
  if (sends.stuckLong) issues.push("sends_stuck_long");
  // Non-critical: BSV_BROADCASTER_KINDS holds something that isn't a movable kind.
  const broadcastCfg = serverBroadcastConfig();
  if (broadcastCfg.invalid.length > 0) issues.push("broadcaster_config_invalid");
  const onBroadcaster = (k: "post_log" | "free_boot") =>
    broadcastCfg.kinds.includes(k) ? ("broadcaster" as const) : ("arc" as const);

  // "ok" = nothing the operator must act on. A failed balance read is a transient
  // WoC hiccup (not operator-actionable), so it does NOT flip ok→false and won't
  // page the operator on every upstream blip. A truly-down server returns no
  // response at all, which the external monitor catches anyway.
  const critical =
    dbInMemory ||
    low ||
    spendDisabled ||
    backlogHigh ||
    ceilingReached ||
    !addressConfigured ||
    sendsUnrecorded ||
    sendsReleasedFree ||
    sends.stuckLong;

  return {
    ok: !critical,
    ts: new Date().toISOString(),
    issues,
    wallet: { balanceSats, spendableSats, low, spendDisabled, addressConfigured },
    anchoring: { pendingCount, backlogHigh },
    sends,
    dailySpend: {
      spentSats: spend.spentSats,
      limitSats: spend.limitSats,
      remainingSats: spend.remainingSats,
      ceilingReached,
    },
    arcStatus: arcStatusSnapshot(), // never throws; informational only
    broadcaster: {
      kinds: {
        post_log: onBroadcaster("post_log"),
        free_boot: onBroadcaster("free_boot"),
        boot: "arc", // browser-built: always ARC until step 7 and its gates
        consolidation: "arc",
      },
      invalid: broadcastCfg.invalid,
    },
    broadcasterShadow: shadowSnapshot(),
  };
}

export async function GET(request: NextRequest) {
  // Optional token gate. Unset = open (still cached + rate-limited).
  const token = process.env.HEALTH_TOKEN?.trim();
  if (token) {
    const provided =
      request.nextUrl.searchParams.get("token") ||
      request.headers
        .get("authorization")
        ?.replace(/^Bearer\s+/i, "")
        .trim();
    if (provided !== token) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  // Rate-limit — a cache miss reads WhatsOnChain.
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (!rateLimit(`health:${ip}`, { limit: 30, windowMs: 60_000 }).success) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  const now = Date.now();
  if (!cached || now - cached.at > CACHE_MS) {
    cached = { snap: await buildSnapshot(), at: now };
  }

  // 200 healthy / 503 critical — a status-code uptime monitor emails on non-200.
  return NextResponse.json(cached.snap, { status: cached.snap.ok ? 200 : 503 });
}
