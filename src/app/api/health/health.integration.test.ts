/**
 * Integration tests for /api/health route handler.
 *
 * Verifies the 200/503 status code logic and the issues[] array for each
 * critical condition: wallet low, kill-switch on, anchor backlog high,
 * daily spend ceiling reached, and no server WIF configured.
 *
 * The wallet balance read (getWalletBalances) is mocked (no WoC contact).
 *
 * The health route has a 10s module-level cache. We bust it per-test by
 * calling vi.resetModules() + re-importing the route handler, which gives
 * each test a fresh module instance with an empty cache.
 *
 * Because vi.resetModules() also re-imports @/lib/db, each test gets a
 * fresh in-memory SQLite with the full schema (from db.ts migrations).
 * That is intentional for health tests: each test owns its entire DB state.
 */

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("health route — integration", () => {
  let ipCounter = 50;
  function nextIp() {
    ipCounter++;
    return `172.16.${Math.floor(ipCounter / 256)}.${ipCounter % 256}`;
  }

  beforeEach(() => {
    vi.resetModules();
    vi.doMock("@/services/bsv/wallet", () => ({
      getBalance: vi.fn().mockResolvedValue(500_000),
      getWalletBalances: vi.fn().mockResolvedValue({ totalSats: 500_000, spendableSats: 500_000 }),
      getServerAddress: vi.fn().mockReturnValue("1ServerWalletAddressForTest"),
      isServerSpendDisabled: vi.fn().mockReturnValue(false),
      sendPayment: vi.fn(),
      SERVER_FEE_BUFFER_SATS: 300,
    }));
    delete process.env.SERVER_DAILY_SPEND_SATS;
    delete process.env.BSV_WALLET_SPEND_DISABLED;
    delete process.env.HEALTH_TOKEN;
    delete process.env.BSV_BROADCASTER_KINDS;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  function makeRequest(ip: string): NextRequest {
    return new NextRequest("http://localhost/api/health", {
      method: "GET",
      headers: { "x-forwarded-for": ip },
    });
  }

  it("broadcaster block: unset → ARC for every kind, no issue", async () => {
    const { GET } = await import("./route");
    const body = await (await GET(makeRequest(nextIp()))).json();
    expect(body.broadcaster).toEqual({
      kinds: { post_log: "arc", free_boot: "arc", boot: "arc", consolidation: "arc" },
      invalid: [],
    });
    expect(body.issues).not.toContain("broadcaster_config_invalid");
    expect(body.broadcasterShadow).toMatchObject({ enabled: false, sent: 0 });
  });

  it("broadcaster block: only server kinds move; bad tokens are a NON-critical, sanitized issue", async () => {
    process.env.BSV_BROADCASTER_KINDS = " post_log , boot, Bad-Token!, consolidation";
    const { GET } = await import("./route");
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(body.broadcaster.kinds).toEqual({
      post_log: "broadcaster",
      free_boot: "arc",
      boot: "arc",
      consolidation: "arc",
    });
    expect(body.broadcaster.invalid).toEqual(["boot", "<invalid>", "consolidation"]);
    expect(body.issues).toContain("broadcaster_config_invalid");
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
  });

  it("returns response with correct snapshot structure", async () => {
    const { GET } = await import("./route");
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(body).toHaveProperty("ok");
    expect(body).toHaveProperty("ts");
    expect(Array.isArray(body.issues)).toBe(true);
    expect(body).toHaveProperty("wallet");
    expect(body).toHaveProperty("anchoring");
    expect(body).toHaveProperty("dailySpend");
    expect(body.wallet).toHaveProperty("balanceSats");
    expect(body.wallet).toHaveProperty("addressConfigured");
    expect(body.anchoring).toHaveProperty("pendingCount");
    expect(body.dailySpend).toHaveProperty("spentSats");
  });

  it("includes the LOG-ONLY arcStatus block: counters from both sources, no issue, ok unchanged", async () => {
    const stats = await import("@/lib/arc-status-stats");
    stats.__resetArcStatusForTests();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const txid = "e".repeat(64);
    stats.recordArcResult(
      "server_send",
      { status: "success", txid, message: "SEEN_ON_NETWORK x" },
      "first"
    );
    stats.recordArcResult("boot_confirm", { status: "success", txid, message: "STORED undefined" });
    stats.recordArcResult("boot_confirm", { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL" });
    log.mockRestore();

    const { GET } = await import("./route");
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.issues).toEqual([]);
    expect(typeof body.arcStatus.since).toBe("number");
    expect(body.arcStatus.bySource).toEqual({
      server_send: { SEEN_ON_NETWORK: 1 },
      boot_confirm: { STORED: 1 },
    });
    expect(body.arcStatus.recent).toHaveLength(2);
    expect(body.arcStatus.recent[0]).toMatchObject({
      source: "server_send",
      status: "SEEN_ON_NETWORK",
    });
    expect(JSON.stringify(body.arcStatus)).not.toContain(txid);
    expect(JSON.stringify(body)).not.toContain("1ServerWalletAddressForTest");
  });

  it("reports wallet_low and 503 when balance is below alert threshold", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");
    vi.mocked(walletMod.getWalletBalances).mockResolvedValue({
      totalSats: 5_000, // below 10_000 threshold
      spendableSats: 5_000,
    });

    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.issues).toContain("wallet_low");
    expect(body.wallet.low).toBe(true);
  });

  /**
   * ⚠ REGRESSION GUARD (production misfire on the openbook fork, 2026-08-14).
   *
   * A non-strict balance read degrades to an empty coin set on any
   * WhatsOnChain failure and returns 0 WITHOUT throwing — so an unreadable
   * wallet arrived here as a balance of zero and reported `wallet_low`
   * (critical, 503, pages the operator) against a wallet holding ~667k sats
   * that was anchoring posts normally. The dangerous half is the second-order
   * effect: an operator taught to ignore this alarm ignores a real one too.
   */
  it("reports balance_read_failed as NON-critical (200) when the balance cannot be read", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");
    vi.mocked(walletMod.getWalletBalances).mockRejectedValue(new Error("WhatsOnChain HTTP 429"));

    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.issues).toContain("balance_read_failed");
    // The whole point: an unreadable wallet must NOT be reported as a low one.
    expect(body.issues).not.toContain("wallet_low");
    expect(body.wallet.low).toBe(false);
  });

  it("asks for a STRICT balance read, so a failed read cannot look like an empty wallet", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");

    await GET(makeRequest(nextIp()));

    // getWalletBalances is strict by construction (throws on a failed read);
    // the degrading spend-side getBalance must not be what health reports.
    expect(walletMod.getWalletBalances).toHaveBeenCalled();
    expect(walletMod.getBalance).not.toHaveBeenCalled();
  });

  it("wallet_low is judged on the TOTAL held, not on what is spendable this minute", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");
    // The newest tx is held → little is spendable right now, but the wallet holds plenty.
    vi.mocked(walletMod.getWalletBalances).mockResolvedValue({
      totalSats: 500_000,
      spendableSats: 0,
    });
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.wallet).toMatchObject({ balanceSats: 500_000, spendableSats: 0, low: false });
  });

  /** Insert a server_sends row directly (counts only reach the body). */
  async function sendRow(over: {
    kind: string;
    state: string;
    ageMs: number;
    unrecorded?: number;
    acked?: number;
  }): Promise<void> {
    const { db } = await import("@/lib/db");
    const t = Date.now() - over.ageMs;
    db.prepare(
      `INSERT INTO server_sends (txid, kind, state, post_id, actor, address, raw_tx, inputs_json,
         created_at, last_sent_at, unrecorded, acked)
       VALUES (?, ?, ?, 1, '1SomeBooster', '1Server', '00', '[]', ?, ?, ?, ?)`
    ).run(randomTxid(), over.kind, over.state, t, t, over.unrecorded ?? 0, over.acked ?? 0);
  }
  function randomTxid(): string {
    return Array.from(
      { length: 64 },
      () => "0123456789abcdef"[Math.floor(Math.random() * 16)]
    ).join("");
  }

  it("CRITICAL sends_unrecorded (503) when a payment went live but could not be recorded", async () => {
    const { GET } = await import("./route");
    await sendRow({ kind: "free_boot", state: "confirmed", ageMs: 60_000, unrecorded: 1 });
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.issues).toContain("sends_unrecorded");
    expect(body.sends.unrecordedLast24h).toBe(1);
  });

  it("CRITICAL sends_released_free (503) for a released free boost; a released post log alone stays 200", async () => {
    const { GET } = await import("./route");
    await sendRow({ kind: "post_log", state: "released", ageMs: 60_000 });
    let res = await GET(makeRequest(nextIp()));
    let body = await res.json();
    expect(res.status).toBe(200);
    expect(body.issues).not.toContain("sends_released_free");
    expect(body.sends).toMatchObject({ releasedLast24h: 1, releasedFreeBoostLast24h: 0 });

    vi.resetModules(); // bust the 10s snapshot cache (fresh in-memory DB too)
    const fresh = await import("./route");
    await sendRow({ kind: "free_boot", state: "released", ageMs: 60_000 });
    res = await fresh.GET(makeRequest(nextIp()));
    body = await res.json();
    expect(res.status).toBe(503);
    expect(body.issues).toContain("sends_released_free");
  });

  it("N2: an unrecorded POST LOG is informational only (200) — the sweep re-anchors it", async () => {
    const { GET } = await import("./route");
    await sendRow({ kind: "post_log", state: "confirmed", ageMs: 60_000, unrecorded: 1 });
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.issues).not.toContain("sends_unrecorded");
    expect(body.sends).toMatchObject({ unrecordedLast24h: 1, unrecordedFreeBoostUnacked: 0 });
  });

  it("N1: acked free-boost alarms (unrecorded / released) no longer page; the raw counts keep them", async () => {
    const { GET } = await import("./route");
    await sendRow({
      kind: "free_boot",
      state: "confirmed",
      ageMs: 60_000,
      unrecorded: 1,
      acked: 1,
    });
    await sendRow({ kind: "free_boot", state: "released", ageMs: 60_000, acked: 1 });
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.issues).not.toContain("sends_unrecorded");
    expect(body.issues).not.toContain("sends_released_free");
    expect(body.sends).toMatchObject({
      unrecordedLast24h: 1,
      releasedFreeBoostLast24h: 1,
      unrecordedFreeBoostUnacked: 0,
      releasedFreeBoostUnacked: 0,
    });
  });

  it("CRITICAL sends_stuck_long (503) for anything unresolved > 2h", async () => {
    const { GET } = await import("./route");
    await sendRow({ kind: "post_log", state: "held", ageMs: 2 * 60 * 60_000 + 60_000 });
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.issues).toEqual(expect.arrayContaining(["sends_stuck", "sends_stuck_long"]));
  });

  it("server send ledger: counts only, and a stuck send is a NON-critical sends_stuck", async () => {
    const { GET } = await import("./route");
    const { db } = await import("@/lib/db");
    const old = Date.now() - 20 * 60_000; // 20 min ago
    db.prepare(
      `INSERT INTO server_sends (txid, kind, state, post_id, actor, address, raw_tx, inputs_json,
         created_at, last_sent_at)
       VALUES (?, 'free_boot', 'held', 1, '1SomeBooster', '1Server', '00', '[]', ?, ?)`
    ).run("a".repeat(64), old, old);
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.issues).toContain("sends_stuck");
    expect(body.sends).toMatchObject({ held: 1, pending: 0, liveUnrecorded: 0, stuck: true });
    // No secrets / identities: no txid, actor or address anywhere in the body.
    const text = JSON.stringify(body);
    expect(text).not.toContain("a".repeat(64));
    expect(text).not.toContain("1SomeBooster");
    expect(text).not.toContain("1Server");
  });

  it("a fresh, empty send ledger reports all zeros and no sends_stuck", async () => {
    const { GET } = await import("./route");
    const body = await (await GET(makeRequest(nextIp()))).json();
    expect(body.sends).toEqual({
      pending: 0,
      held: 0,
      liveUnrecorded: 0,
      oldestUnresolvedSec: 0,
      stuck: false,
      stuckLong: false,
      releasedLast24h: 0,
      releasedFreeBoostLast24h: 0,
      unrecordedLast24h: 0,
      releasedFreeBoostUnacked: 0,
      unrecordedFreeBoostUnacked: 0,
    });
    expect(body.issues).not.toContain("sends_stuck");
  });

  it("reports kill_switch_on and 503 when server spending is disabled", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");
    vi.mocked(walletMod.isServerSpendDisabled).mockReturnValue(true);

    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.issues).toContain("kill_switch_on");
    expect(body.wallet.spendDisabled).toBe(true);
  });

  it("CRITICAL db_in_memory (503) if the build-phase flag is set while serving", async () => {
    const prev = process.env.NEXT_PHASE;
    process.env.NEXT_PHASE = "phase-production-build";
    try {
      const { GET } = await import("./route");
      const res = await GET(makeRequest(nextIp()));
      const body = await res.json();
      expect(res.status).toBe(503);
      expect(body.issues).toContain("db_in_memory");
    } finally {
      if (prev === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = prev;
    }
  });

  it("reports no_server_wif and 503 when getServerAddress returns null", async () => {
    const { GET } = await import("./route");
    const walletMod = await import("@/services/bsv/wallet");
    vi.mocked(walletMod.getServerAddress).mockReturnValue(null);

    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.issues).toContain("no_server_wif");
    expect(body.wallet.addressConfigured).toBe(false);
  });

  it("reports anchor_backlog_high and 503 when more than 25 orphan posts exist", async () => {
    // Import the fresh db instance for this test's module scope
    const { db } = await import("@/lib/db");

    // Insert 26 orphan posts (tx_id NULL) — fresh DB, so no cleanup needed
    const stmt = db.prepare(
      `INSERT INTO posts (content, author_name, signature, pubkey, tx_id, created_at)
       VALUES (?, ?, ?, ?, NULL, datetime('now', '-10 minutes'))`
    );
    for (let i = 0; i < 26; i++) {
      stmt.run(`Orphan health test ${i}`, "anon_hlt", "sig", "pk");
    }

    // Import the route AFTER seeding — same fresh module scope sees the same db
    const { GET } = await import("./route");
    const res = await GET(makeRequest(nextIp()));
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.issues).toContain("anchor_backlog_high");
    expect(body.anchoring.pendingCount).toBeGreaterThanOrEqual(26);
    expect(body.anchoring.backlogHigh).toBe(true);
  });

  it("returns 429 after rate limit is exceeded (31st request from same IP)", async () => {
    const { GET } = await import("./route");
    const ip = "10.99.99.96";
    // Rate limit is 30/min for health
    for (let i = 0; i < 30; i++) {
      await GET(makeRequest(ip));
    }
    const res = await GET(makeRequest(ip));
    expect(res.status).toBe(429);
  });

  it("returns 401 with a HEALTH_TOKEN set and wrong/missing token", async () => {
    process.env.HEALTH_TOKEN = "secret-test-token";
    try {
      const { GET } = await import("./route");
      const res = await GET(makeRequest(nextIp()));
      expect(res.status).toBe(401);
    } finally {
      delete process.env.HEALTH_TOKEN;
    }
  });

  it("returns non-401 when HEALTH_TOKEN is set and correct token provided", async () => {
    process.env.HEALTH_TOKEN = "secret-test-token";
    try {
      const { GET } = await import("./route");
      const req = new NextRequest("http://localhost/api/health?token=secret-test-token", {
        method: "GET",
        headers: { "x-forwarded-for": nextIp() },
      });
      const res = await GET(req);
      expect(res.status).not.toBe(401);
    } finally {
      delete process.env.HEALTH_TOKEN;
    }
  });
});
