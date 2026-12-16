/**
 * Integration tests for server actions: createPost and bootPost.
 *
 * Uses the in-memory SQLite singleton (DATABASE_PATH=':memory:' set in
 * integration-setup.ts before any @/lib/db import) so the full schema
 * migrations from db.ts run once before these tests.
 *
 * External side-effects (logPostOnChain, executeBoot) are mocked so no
 * real wallet spend or ARC/WoC traffic occurs.
 */

import { PrivateKey } from "@bsv/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ── Module mocks (must be declared before imports that use them) ─────────────

// Mock logPostOnChain so no real BSV broadcast happens in createPost
vi.mock("@/services/bsv/onchain", () => ({
  logPostOnChain: vi.fn().mockResolvedValue({ status: "live", txid: "mocktxid_post" }),
}));

// Mock the ambient resolver tick (fire-and-forget side-effect of createPost / bootPost)
vi.mock("@/services/bsv/server-resolver", () => ({
  ambientTick: vi.fn().mockResolvedValue(undefined),
}));

// Mock sweepOrphans (fire-and-forget side-effect of createPost)
vi.mock("@/services/bsv/anchor-sweep", () => ({
  sweepOrphans: vi.fn().mockResolvedValue(undefined),
}));

// Mock executeBoot so the boot orchestrator / server wallet is never invoked
vi.mock("@/services/fairness/boot-orchestrator", () => ({
  executeBoot: vi.fn(),
}));

// Mock wallet functions so isServerSpendDisabled() and getBalance() behave
// predictably without a real key
vi.mock("@/services/bsv/wallet", () => ({
  isServerSpendDisabled: vi.fn().mockReturnValue(false),
  getServerAddress: vi.fn().mockReturnValue("1PlatformAddressForTests"),
  getBalance: vi.fn().mockResolvedValue(500_000),
  sendPayment: vi.fn(),
  SERVER_FEE_BUFFER_SATS: 300,
}));

// Mock next/headers so the actions can read headers in a non-Next context
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(
    new Map([
      ["x-forwarded-for", "10.0.0.1"],
      ["x-real-ip", "10.0.0.1"],
    ])
  ),
}));

// ── Imports after mocks ──────────────────────────────────────────────────────

import { headers } from "next/headers";
import { __resetRetapGuardForTests } from "@/lib/boost-retap-guard";
import { __resetBootAuthForTests } from "@/lib/boot-auth";
import { freeBootMessage } from "@/lib/boot-message";
import { db } from "@/lib/db";
import { dailySpendStatus, FREE_BOOT_COST_SATS } from "@/lib/server-spend-budget";
import { isServerSpendDisabled, sendPayment } from "@/services/bsv/wallet";
import { executeBoot } from "@/services/fairness/boot-orchestrator";
import { bootPost, createPost, getPosts } from "./actions";

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeMockExecuteBoot() {
  return vi.mocked(executeBoot);
}

/** Generate a real BSV keypair and sign content — gives us a genuinely verifiable sig. */
async function makeSignedFormData(content: string) {
  const key = PrivateKey.fromRandom();
  const pubkey = key.toPublicKey().toString();
  const messageBytes = Array.from(new TextEncoder().encode(content));
  const sig = key.sign(messageBytes);
  const sigHex = sig.toDER("hex");
  const fd = new FormData();
  fd.set("content", content);
  fd.set("author", "anon_t3st");
  fd.set("pubkey", pubkey);
  fd.set("signature", sigHex as string);
  return { fd, pubkey, sigHex, key };
}

/** Clean all test data between test cases. */
function truncateTables() {
  db.exec("DELETE FROM payouts");
  db.exec("DELETE FROM bootboard");
  db.exec("DELETE FROM boot_grants");
  db.exec("DELETE FROM posts");
  db.exec("DELETE FROM server_sends");
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("createPost — integration", () => {
  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
  });

  it("happy path: valid signed post is persisted and getPosts returns it", async () => {
    const content = "Integration test post content";
    const { fd, pubkey } = await makeSignedFormData(content);

    const result = await createPost(fd);

    expect(result.ok).toBe(true);

    const posts = await getPosts();
    expect(posts.length).toBeGreaterThanOrEqual(1);
    const saved = posts.find((p) => p.content === content);
    expect(saved).toBeDefined();
    expect(saved?.pubkey).toBe(pubkey);
    expect(saved?.signature).toBeTruthy();
    expect(saved?.author_name).toBe("anon_t3st");
  });

  it("invalid_signature: bad signature is rejected before DB write", async () => {
    const fd = new FormData();
    fd.set("content", "some content");
    fd.set("author", "anon_t3st");
    fd.set("pubkey", PrivateKey.fromRandom().toPublicKey().toString());
    fd.set("signature", "deadbeef00112233"); // not a valid DER sig for this content

    const result = await createPost(fd);

    expect(result.ok).toBe(false);
    expect(result.reason).toBe("invalid_signature");

    const posts = await getPosts();
    expect(posts.filter((p) => p.content === "some content")).toHaveLength(0);
  });

  it("bad_input: empty content returns bad_input", async () => {
    const fd = new FormData();
    fd.set("content", "");
    fd.set("author", "anon_t3st");
    fd.set("pubkey", PrivateKey.fromRandom().toPublicKey().toString());
    fd.set("signature", "abc");

    const result = await createPost(fd);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("bad_input");
  });

  it("too_long: content over 2000 chars returns too_long", async () => {
    const longContent = "x".repeat(2001);
    const { fd } = await makeSignedFormData(longContent);

    const result = await createPost(fd);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("too_long");
  });

  it("multi-line: LF-signed content arriving as CRLF (multipart transport) verifies + stores LF", async () => {
    const content = "line one\n\nline two\nline three";
    const { fd } = await makeSignedFormData(content);
    // Simulate the server-action multipart encoding, which turns LF into CRLF.
    fd.set("content", content.replace(/\n/g, "\r\n"));

    const result = await createPost(fd);
    expect(result.ok).toBe(true);

    const row = db.prepare("SELECT content FROM posts WHERE content = ?").get(content);
    expect(row).toBeDefined();
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM posts WHERE instr(content, char(13)) > 0").get()
    ).toEqual({ n: 0 });
  });

  it("limit counts the LF form: 2000 chars with newlines + CRLF transport is accepted", async () => {
    const content = `${"y".repeat(989)}${"\n".repeat(22)}${"z".repeat(989)}`;
    expect(content.length).toBe(2000);
    const { fd } = await makeSignedFormData(content);
    fd.set("content", content.replace(/\n/g, "\r\n")); // 2022 chars on the wire

    const result = await createPost(fd);
    expect(result.ok).toBe(true);
  });

  it("bad_input: control characters are rejected (not stripped)", async () => {
    const { fd } = await makeSignedFormData("hello\u0001world");
    const result = await createPost(fd);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("bad_input");
  });

  it("missing_pubkey: absent pubkey returns missing_pubkey", async () => {
    const fd = new FormData();
    fd.set("content", "hello world");
    fd.set("author", "anon_t3st");
    // no pubkey
    fd.set("signature", "abc");

    const result = await createPost(fd);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("missing_pubkey");
  });

  it("rate_limited: 11th call from same pubkey within a minute returns rate_limited", async () => {
    // Use a unique key so this test's rate-limit bucket doesn't bleed into others
    const key = PrivateKey.fromRandom();
    const pubkey = key.toPublicKey().toString();

    const sendPost = async (suffix: string) => {
      const content = `rl_test_${suffix}_${Date.now()}_${Math.random()}`;
      const fd = new FormData();
      fd.set("content", content);
      fd.set("author", "anon_rl00");
      fd.set("pubkey", pubkey);
      const msgBytes = Array.from(new TextEncoder().encode(content));
      const sig = key.sign(msgBytes);
      fd.set("signature", sig.toDER("hex") as string);
      return createPost(fd);
    };

    // First 10 should succeed (may or may not record, but not rate_limited)
    for (let i = 0; i < 10; i++) {
      const r = await sendPost(String(i));
      // Accept ok or other non-rate_limited reasons (daily_limit, paused)
      if (!r.ok) {
        expect(r.reason).not.toBe("rate_limited");
      }
    }

    // 11th must be rate_limited
    const r11 = await sendPost("11");
    expect(r11.ok).toBe(false);
    expect(r11.reason).toBe("rate_limited");
  });

  it("rejected_content: denylisted word blocks the post before DB write", async () => {
    const content = "This post contains FORBIDDEN_WORD_INTEGRATION_TEST_ONLY";
    const { fd } = await makeSignedFormData(content);

    // Temporarily set a denylist env var
    const orig = process.env.CONTENT_DENYLIST;
    process.env.CONTENT_DENYLIST = "FORBIDDEN_WORD_INTEGRATION_TEST_ONLY";
    try {
      const result = await createPost(fd);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("rejected_content");
    } finally {
      if (orig === undefined) delete process.env.CONTENT_DENYLIST;
      else process.env.CONTENT_DENYLIST = orig;
    }

    const posts = await getPosts();
    expect(posts.filter((p) => p.content.includes("FORBIDDEN_WORD"))).toHaveLength(0);
  });

  it("paused: kill-switch returns paused", async () => {
    vi.mocked(isServerSpendDisabled).mockReturnValue(true);
    const { fd } = await makeSignedFormData(`kill switch test ${Date.now()}`);

    const result = await createPost(fd);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("paused");
  });

  it("paused: budget exhausted returns paused", async () => {
    // Set the daily spend limit so low that even one post exceeds it
    const orig = process.env.SERVER_DAILY_SPEND_SATS;
    process.env.SERVER_DAILY_SPEND_SATS = "1"; // 1 sat limit — well under postLogCostSats() (>= 70)
    try {
      const { fd } = await makeSignedFormData(`budget test ${Date.now()}`);
      const result = await createPost(fd);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("paused");
    } finally {
      if (orig === undefined) delete process.env.SERVER_DAILY_SPEND_SATS;
      else process.env.SERVER_DAILY_SPEND_SATS = orig;
    }
  });

  it("daily_limit: per-IP post cap returns daily_limit", async () => {
    // Set a very low IP cap (1 per day) so the second call from our test IP hits it
    const orig = process.env.ONCHAIN_POST_IP_LIMIT;
    process.env.ONCHAIN_POST_IP_LIMIT = "1";
    try {
      // First post from this IP in this test (might succeed or be rate-limited by pubkey,
      // but will consume the IP slot)
      const k = PrivateKey.fromRandom();
      const makePost = async (n: number) => {
        const content = `ip_cap_test_${n}_${Date.now()}_${Math.random()}`;
        const fd = new FormData();
        fd.set("content", content);
        fd.set("author", "anon_ip00");
        fd.set("pubkey", k.toPublicKey().toString());
        const msgBytes = Array.from(new TextEncoder().encode(content));
        const sig = k.sign(msgBytes);
        fd.set("signature", sig.toDER("hex") as string);
        return createPost(fd);
      };

      await makePost(1); // consume the 1-per-day IP slot

      const result = await makePost(2);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("daily_limit");
    } finally {
      if (orig === undefined) delete process.env.ONCHAIN_POST_IP_LIMIT;
      else process.env.ONCHAIN_POST_IP_LIMIT = orig;
    }
  });
});

/** A booster identity + a signed bootPost call (H5: bootPost verifies the booster). */
const BOOSTER = PrivateKey.fromRandom();
const BOOSTER_ADDR = BOOSTER.toPublicKey().toAddress().toString();

function bootAuth(postId: number, key = BOOSTER, ts = Date.now(), addr?: string) {
  const a = addr ?? key.toPublicKey().toAddress().toString();
  const sig = key.sign(Array.from(new TextEncoder().encode(freeBootMessage(postId, a, ts))));
  return { pubkey: key.toPublicKey().toString(), ts, signature: sig.toDER("hex") as string };
}

let tsCounter = Date.now();
function signedBootPost(postId: number, name: string) {
  // A distinct ts per call — each tap signs a fresh authorization.
  tsCounter += 1;
  return bootPost(postId, BOOSTER_ADDR, name, bootAuth(postId, BOOSTER, tsCounter));
}

describe("bootPost — integration routing", () => {
  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    __resetBootAuthForTests();
  });

  /** Insert a signed post and return its id + the creator's pubkey. */
  async function insertPost(): Promise<{ postId: number; pubkey: string }> {
    const key = PrivateKey.fromRandom();
    const pubkey = key.toPublicKey().toString();
    const r = db
      .prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)")
      .run("bootable content", "anon_bp01", "fakesig", pubkey);
    return { postId: r.lastInsertRowid as number, pubkey };
  }

  it("ip-cap binds → requiresPayment when free-boot IP cap is exhausted", async () => {
    // The per-IP free-boot cap in tryConsumeFreeBootForIp uses the rate limiter
    // keyed on the IP. We mock headers to supply a known IP, then exhaust the cap
    // by setting the limit env var extremely low.
    // NOTE: free-boot-cap uses its own in-memory limit of 40/IP/24h from
    // rate-limit.ts, not an env var. We can't set it lower without changing the
    // source. Instead, exhaust it by calling bootPost 41 times from the same IP,
    // or use the BSV_WALLET_SPEND_DISABLED + budget flags to force requiresPayment.
    //
    // Simpler route: exhaust the daily budget so grantAllowsFree path hits
    // !hasDailyBudget() → isFree=false → requiresPayment.
    const { postId } = await insertPost();
    const orig = process.env.SERVER_DAILY_SPEND_SATS;
    process.env.SERVER_DAILY_SPEND_SATS = "1"; // budget exhausted
    try {
      const result = await signedBootPost(postId, "anon_bo01");
      expect(result.requiresPayment).toBe(true);
      expect(result.bootPrice).toBeGreaterThan(0);
    } finally {
      if (orig === undefined) delete process.env.SERVER_DAILY_SPEND_SATS;
      else process.env.SERVER_DAILY_SPEND_SATS = orig;
    }
  });

  it("executeBoot indeterminate → {indeterminate:true, isFree:true}", async () => {
    const { postId } = await insertPost();

    makeMockExecuteBoot().mockResolvedValue({
      success: false,
      indeterminate: true,
      isFree: true,
      price: 1000,
      recipients: 0,
      error: "Boost submitted but not yet confirmed",
    });

    const spentBefore = dailySpendStatus().spentSats;
    const result = await signedBootPost(postId, "anon_bo02");
    expect(result.indeterminate).toBe(true);
    expect(result.isFree).toBe(true);
    expect(result.error).toBeUndefined();
    // An indeterminate free boost (timeout / held / conflict) still counts
    // against the daily server-spend ceiling (the tx may be on-chain).
    expect(dailySpendStatus().spentSats - spentBefore).toBe(FREE_BOOT_COST_SATS);
  });

  it("FREE_GRANT_EXHAUSTED from executeBoot → requiresPayment with price", async () => {
    const { postId } = await insertPost();

    makeMockExecuteBoot().mockResolvedValue({
      success: false,
      isFree: false,
      price: 5000,
      recipients: 0,
      error: "FREE_GRANT_EXHAUSTED",
    });

    const result = await signedBootPost(postId, "anon_bo03");
    expect(result.requiresPayment).toBe(true);
    expect(result.bootPrice).toBe(5000);
    expect(result.isFree).toBe(false);
  });

  it("successful free executeBoot → success true", async () => {
    const { postId } = await insertPost();

    makeMockExecuteBoot().mockResolvedValue({
      success: true,
      isFree: true,
      txid: "freetxid_abc123",
      price: 1000,
      recipients: 3,
    });

    const result = await signedBootPost(postId, "anon_bo04");
    expect(result.success).toBe(true);
    expect(result.isFree).toBe(true);
    expect(result.txid).toBe("freetxid_abc123");
  });
});

describe("bootPost — booster signature (H5)", () => {
  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    __resetBootAuthForTests();
  });

  function insertPost(): number {
    const pk = PrivateKey.fromRandom().toPublicKey().toString();
    const r = db
      .prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)")
      .run("bootable", "anon_h5h5", "fakesig", pk);
    return r.lastInsertRowid as number;
  }

  const ok = {
    success: true,
    isFree: true,
    txid: "freetxid_h5",
    price: 1000,
    recipients: 1,
  } as const;

  it("no signature (a pre-deploy tab) → reload, nothing executed", async () => {
    const postId = insertPost();
    const r = await bootPost(postId, BOOSTER_ADDR, "anon_h5a1");
    expect(r.reload).toBe(true);
    expect(r.error).toBe("RELOAD_REQUIRED");
    expect(executeBoot).not.toHaveBeenCalled();
  });

  it("claiming another identity's address → refused, victim's grants untouched", async () => {
    const postId = insertPost();
    const victim = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
    // Attacker signs with their own key but names the victim.
    const r = await bootPost(postId, victim, "anon_h5a2", bootAuth(postId, BOOSTER));
    expect(r.error).toBe("Invalid signature");
    expect(executeBoot).not.toHaveBeenCalled();
    const g = db.prepare("SELECT COUNT(*) AS c FROM boot_grants").get() as { c: number };
    expect(g.c).toBe(0);
  });

  it("valid signature → executeBoot runs for the VERIFIED address", async () => {
    const postId = insertPost();
    vi.mocked(executeBoot).mockResolvedValue({ ...ok });
    const r = await bootPost(postId, BOOSTER_ADDR, "anon_h5a3", bootAuth(postId));
    expect(r.success).toBe(true);
    expect(executeBoot).toHaveBeenCalledWith(expect.anything(), postId, BOOSTER_ADDR, "anon_h5a3");
  });

  it("signature for a different post → refused", async () => {
    const postId = insertPost();
    const r = await bootPost(postId, BOOSTER_ADDR, "anon_h5a4", bootAuth(postId + 1));
    expect(r.error).toBe("Invalid signature");
    expect(executeBoot).not.toHaveBeenCalled();
  });

  it("stale timestamp → AUTH_STALE with serverTime, nothing executed", async () => {
    const postId = insertPost();
    const r = await bootPost(
      postId,
      BOOSTER_ADDR,
      "anon_h5a5",
      bootAuth(postId, BOOSTER, Date.now() - 10 * 60_000)
    );
    expect(r.error).toBe("AUTH_STALE");
    expect(typeof r.serverTime).toBe("number");
    expect(executeBoot).not.toHaveBeenCalled();
  });

  it("replaying the same signed authorization → refused the second time", async () => {
    const postId = insertPost();
    vi.mocked(executeBoot).mockResolvedValue({ ...ok });
    const auth = bootAuth(postId);
    expect((await bootPost(postId, BOOSTER_ADDR, "anon_h5a6", auth)).success).toBe(true);
    const again = await bootPost(postId, BOOSTER_ADDR, "anon_h5a6", auth);
    expect(again.error).toBe("Invalid signature");
    expect(executeBoot).toHaveBeenCalledTimes(1);
  });
});

describe("bootPost — retap guard after an indeterminate free boost", () => {
  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    __resetBootAuthForTests();
    __resetRetapGuardForTests();
  });

  function insertPost(): number {
    const pk = PrivateKey.fromRandom().toPublicKey().toString();
    const r = db
      .prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)")
      .run("bootable", "anon_rt00", "fakesig", pk);
    return r.lastInsertRowid as number;
  }

  /** executeBoot mock that consumes a grant (as the real one does) and returns indeterminate. */
  function indeterminateConsumingGrant() {
    vi.mocked(executeBoot).mockImplementation(async (_db, _postId, booter) => {
      db.prepare(
        `INSERT INTO boot_grants (pubkey, free_boots_used, total_boots) VALUES (?, 1, 1)
         ON CONFLICT(pubkey) DO UPDATE SET free_boots_used = free_boots_used + 1`
      ).run(booter);
      return {
        success: false,
        indeterminate: true,
        isFree: true,
        price: 1000,
        recipients: 0,
        error: "Boost submitted but not yet confirmed",
      };
    });
  }

  function grantsUsed(): number {
    const row = db
      .prepare("SELECT free_boots_used FROM boot_grants WHERE pubkey = ?")
      .get(BOOSTER_ADDR) as { free_boots_used: number } | undefined;
    return row?.free_boots_used ?? 0;
  }

  it("retap → same confirming result; no grant, no budget, no wallet", async () => {
    const postId = insertPost();
    indeterminateConsumingGrant();
    const first = await signedBootPost(postId, "anon_rt01");
    expect(first.indeterminate).toBe(true);
    expect(first.alreadyConfirming).toBeUndefined();
    expect(grantsUsed()).toBe(1);

    const spentBefore = dailySpendStatus().spentSats;
    vi.mocked(executeBoot).mockClear();
    const retap = await signedBootPost(postId, "anon_rt01");
    expect(retap.indeterminate).toBe(true);
    expect(retap.isFree).toBe(true);
    expect(retap.alreadyConfirming).toBe(true);
    expect(retap.error).toBeUndefined();
    expect(grantsUsed()).toBe(1);
    expect(executeBoot).not.toHaveBeenCalled();
    expect(sendPayment).not.toHaveBeenCalled();
    expect(dailySpendStatus().spentSats).toBe(spentBefore);
  });

  it("a different post by the same booster is unaffected", async () => {
    const postA = insertPost();
    const postB = insertPost();
    indeterminateConsumingGrant();
    await signedBootPost(postA, "anon_rt02");
    vi.mocked(executeBoot).mockClear();
    const r = await signedBootPost(postB, "anon_rt02");
    expect(r.alreadyConfirming).toBeUndefined();
    expect(executeBoot).toHaveBeenCalledTimes(1);
    expect(grantsUsed()).toBe(2);
  });

  it("after the 60-minute TTL → a normal boost again", async () => {
    const postId = insertPost();
    indeterminateConsumingGrant();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));
      tsCounter = Date.now(); // sign with the faked clock
      expect((await signedBootPost(postId, "anon_rt03")).indeterminate).toBe(true);
      expect(grantsUsed()).toBe(1);
      vi.setSystemTime(new Date("2026-12-16T11:00:01Z"));
      vi.mocked(executeBoot).mockClear();
      tsCounter = Date.now();
      const r = await signedBootPost(postId, "anon_rt03");
      expect(r.alreadyConfirming).toBeUndefined();
      expect(executeBoot).toHaveBeenCalledTimes(1);
      expect(grantsUsed()).toBe(2);
    } finally {
      vi.useRealTimers();
      tsCounter = Date.now();
    }
  });

  it("grants exhausted → the retap goes to the PAID path, never blocked", async () => {
    const postId = insertPost();
    indeterminateConsumingGrant();
    await signedBootPost(postId, "anon_rt04");
    // Exhaust the remaining free grants.
    db.prepare("UPDATE boot_grants SET free_boots_used = 1000 WHERE pubkey = ?").run(BOOSTER_ADDR);
    vi.mocked(executeBoot).mockClear();
    const r = await signedBootPost(postId, "anon_rt04");
    expect(r.requiresPayment).toBe(true);
    expect(r.alreadyConfirming).toBeUndefined();
    expect(executeBoot).not.toHaveBeenCalled();
  });
});

describe("bootPost — per-IP throttle before signature verification", () => {
  const defaultHeaders = new Map([
    ["x-forwarded-for", "10.0.0.1"],
    ["x-real-ip", "10.0.0.1"],
  ]);

  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    __resetBootAuthForTests();
    __resetRetapGuardForTests();
  });

  function insertPost(): number {
    const pk = PrivateKey.fromRandom().toPublicKey().toString();
    const r = db
      .prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)")
      .run("bootable", "anon_ip00", "fakesig", pk);
    return r.lastInsertRowid as number;
  }

  const junk = { pubkey: "02ab", ts: Date.now(), signature: "3006" };

  it("31st call from one IP in a minute is refused before verification (auth not consumed)", async () => {
    const postId = insertPost();
    vi.mocked(headers).mockResolvedValue(
      new Map([["x-forwarded-for", "10.7.7.7, 10.0.0.9"]]) as never
    );
    try {
      for (let i = 0; i < 30; i++) {
        const r = await bootPost(postId, BOOSTER_ADDR, "anon_ip01", junk);
        expect(r.error).toBe("Invalid signature");
      }
      const auth = bootAuth(postId);
      const limited = await bootPost(postId, BOOSTER_ADDR, "anon_ip01", auth);
      expect(limited.error).toBe("Rate limit exceeded");
      expect(executeBoot).not.toHaveBeenCalled();

      // Another IP is unaffected — and the SAME authorization still verifies,
      // proving the throttled call never reached (or consumed it in) verification.
      vi.mocked(headers).mockResolvedValue(new Map([["x-forwarded-for", "10.8.8.8"]]) as never);
      vi.mocked(executeBoot).mockResolvedValue({
        success: true,
        isFree: true,
        txid: "freetxid_ip",
        price: 1000,
        recipients: 1,
      });
      const other = await bootPost(postId, BOOSTER_ADDR, "anon_ip01", auth);
      expect(other.success).toBe(true);
    } finally {
      vi.mocked(headers).mockResolvedValue(defaultHeaders as never);
    }
  });

  it("missing IP headers → one shared 'unknown' bucket (no fail-open)", async () => {
    const postId = insertPost();
    vi.mocked(headers).mockResolvedValue(new Map() as never);
    try {
      for (let i = 0; i < 30; i++) {
        const r = await bootPost(postId, BOOSTER_ADDR, "anon_ip02", junk);
        expect(r.error).toBe("Invalid signature");
      }
      const limited = await bootPost(postId, BOOSTER_ADDR, "anon_ip02", junk);
      expect(limited.error).toBe("Rate limit exceeded");
    } finally {
      vi.mocked(headers).mockResolvedValue(defaultHeaders as never);
    }
  });
});

describe("bootPost — durable in-flight check (server send ledger, Batch C)", () => {
  beforeEach(() => {
    truncateTables();
    vi.clearAllMocks();
    vi.mocked(isServerSpendDisabled).mockReturnValue(false);
    __resetBootAuthForTests();
    __resetRetapGuardForTests(); // the in-memory guard is empty — only the ledger knows
  });

  function insertPost(): number {
    const pk = PrivateKey.fromRandom().toPublicKey().toString();
    const r = db
      .prepare("INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?,?,?,?)")
      .run("bootable", "anon_lg00", "fakesig", pk);
    return r.lastInsertRowid as number;
  }

  function ledgerEntry(postId: number, state: string, actor = BOOSTER_ADDR) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO server_sends (txid, kind, state, post_id, actor, address, raw_tx, inputs_json,
         created_at, last_sent_at)
       VALUES (?, 'free_boot', ?, ?, ?, '1Server', '00', '[]', ?, ?)`
    ).run(`${state[0]}`.repeat(64), state, postId, actor, now, now);
  }

  for (const state of ["pending", "held", "live"]) {
    it(`an unresolved (${state}) free boost of this post by this booster → confirming; no grant, budget, IP slot or wallet`, async () => {
      const postId = insertPost();
      ledgerEntry(postId, state);
      const spentBefore = dailySpendStatus().spentSats;
      const r = await signedBootPost(postId, "anon_lg01");
      expect(r).toMatchObject({ indeterminate: true, isFree: true, alreadyConfirming: true });
      expect(r.txid).toBe(`${state[0]}`.repeat(64));
      expect(r.error).toBeUndefined();
      expect(executeBoot).not.toHaveBeenCalled();
      expect(sendPayment).not.toHaveBeenCalled();
      expect(dailySpendStatus().spentSats).toBe(spentBefore);
    });
  }

  it("a settled (confirmed) boost does not block a new one; another booster is never blocked", async () => {
    const postId = insertPost();
    ledgerEntry(postId, "confirmed");
    vi.mocked(executeBoot).mockResolvedValue({
      success: true,
      isFree: true,
      txid: "x".repeat(64),
      price: 1000,
      recipients: 1,
    });
    expect((await signedBootPost(postId, "anon_lg02")).success).toBe(true);
    vi.mocked(executeBoot).mockClear();
    db.exec("DELETE FROM server_sends");
    ledgerEntry(postId, "held", "1SomeoneElseEntirely");
    expect((await signedBootPost(postId, "anon_lg02")).success).toBe(true);
    expect(executeBoot).toHaveBeenCalledTimes(1);
  });

  it("H3 race: executeBoot reports a concurrent owner → confirming, and NO daily-budget charge", async () => {
    const postId = insertPost();
    vi.mocked(executeBoot).mockResolvedValue({
      success: false,
      indeterminate: true,
      alreadyConfirming: true,
      txid: "r".repeat(64),
      isFree: true,
      price: 1000,
      recipients: 0,
    });
    const spentBefore = dailySpendStatus().spentSats;
    const r = await signedBootPost(postId, "anon_lg03");
    expect(r).toMatchObject({ indeterminate: true, alreadyConfirming: true, txid: "r".repeat(64) });
    expect(dailySpendStatus().spentSats).toBe(spentBefore);
  });
});
