import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import { activeProvider, arcProvider } from "./broadcast-provider";
import { __setBroadcasterFetchForTests, BROADCASTER_URL } from "./broadcaster-client";
import { __setBroadcasterTimingForTests, broadcasterProvider } from "./broadcaster-provider";
import { applyOutcome, networkAnswered } from "./send-flow";
import { memoryStorage, SendLedger } from "./send-ledger";

// ── A real signed tx whose input carries its source tx (so EF exists). ──
const KEY = PrivateKey.fromRandom();
async function signedTx(withSource = true): Promise<Transaction> {
  const src = new Transaction();
  src.addInput({
    sourceTXID: "11".repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(KEY.toAddress()) as never,
    sequence: 0xffffffff,
  });
  src.addOutput({ lockingScript: new P2PKH().lock(KEY.toAddress()), satoshis: 10_000 });
  const tx = new Transaction();
  tx.addInput({
    sourceTransaction: src,
    sourceOutputIndex: 0,
    unlockingScriptTemplate: new P2PKH().unlock(KEY),
  });
  tx.addOutput({ lockingScript: new P2PKH().lock(KEY.toAddress()), satoshis: 9_000 });
  await tx.sign();
  if (!withSource) {
    const bare = Transaction.fromHex(tx.toHex()); // no source txs → no EF
    return bare;
  }
  return tx;
}

// ── A scripted Broadcaster. Each GET/POST takes the next scripted answer. ──
type Scripted = { status: number; body?: unknown } | Error;
let gets: Scripted[];
let posts: Scripted[];
let calls: Array<{ method: string; url: string; init?: RequestInit }>;
const competitorGets = new Map<string, Scripted>();

function respond(s: Scripted | undefined): Response {
  if (!s) return new Response(JSON.stringify({ error: "transaction not found" }), { status: 404 });
  if (s instanceof Error) throw s;
  return new Response(s.body === undefined ? "" : JSON.stringify(s.body), { status: s.status });
}

beforeEach(() => {
  gets = [];
  posts = [];
  calls = [];
  competitorGets.clear();
  broadcastTx.mockReset();
  __setBroadcasterTimingForTests({ pollDelaysMs: [1, 1, 1] });
  __setBroadcasterFetchForTests(async (url, init) => {
    calls.push({ method: init?.method ?? "GET", url, init });
    if (init?.method === "POST") return respond(posts.shift());
    const txid = url.split("/tx/")[1];
    if (competitorGets.has(txid)) return respond(competitorGets.get(txid));
    return respond(gets.shift());
  });
});
afterEach(() => {
  __setBroadcasterFetchForTests();
  __setBroadcasterTimingForTests();
});

const NOT_FOUND = { status: 404, body: { error: "transaction not found" } };
const row = (txStatus: string, extra: Record<string, unknown> = {}) => ({
  status: 200,
  body: { txStatus, ...extra },
});
const received = { status: 202, body: { status: 202, txStatus: "RECEIVED" } };
const postsMade = () => calls.filter((c) => c.method === "POST").length;

describe("broadcasterProvider: OFF", () => {
  it("activeProvider still returns ARC for every kind", () => {
    for (const k of [undefined, "boot", "consolidation", "free_boot", "post_log"] as const) {
      expect(activeProvider(k)).toBe(arcProvider);
    }
    expect(broadcasterProvider.name).toBe("broadcaster");
  });
});

describe("broadcasterProvider: requests", () => {
  it("POSTs EF as text/plain to the pinned host, never with credentials", async () => {
    const tx = await signedTx();
    gets.push(NOT_FOUND, row("SEEN_MULTIPLE_NODES"));
    posts.push(received);
    await broadcasterProvider.send(tx, { timeoutMs: 10_000 });
    expect(BROADCASTER_URL).toBe("https://arcade-us-1.bsvblockchain.tech");
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe(`${BROADCASTER_URL}/tx`);
    expect(post?.init?.body).toBe(tx.toHexEF());
    expect((post?.init?.headers as Record<string, string>)["Content-Type"]).toBe("text/plain");
    for (const c of calls) expect(c.init?.credentials).toBe("omit");
    expect(calls[0].url).toBe(`${BROADCASTER_URL}/tx/${tx.id("hex")}`);
  });
});

describe("broadcasterProvider: flows", () => {
  it("new tx: GET 404 → POST RECEIVED → poll → ACCEPTED → SEEN → SEEN_MULTIPLE_NODES → live", async () => {
    gets.push(
      NOT_FOUND,
      row("RECEIVED"),
      row("ACCEPTED_BY_NETWORK"),
      row("SEEN_ON_NETWORK"),
      row("SEEN_MULTIPLE_NODES")
    );
    posts.push(received);
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 });
    expect(r).toMatchObject({ outcome: "live", answered: true, provider: "broadcaster" });
    expect(postsMade()).toBe(1);
  });

  it("already known and settled (seen by several nodes) → returned with NO POST", async () => {
    gets.push(row("SEEN_MULTIPLE_NODES"));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "live",
    });
    expect(postsMade()).toBe(0);
  });

  it("PENDING_RETRY → held, NOT answered, no POST (the Broadcaster is re-trying)", async () => {
    gets.push(row("PENDING_RETRY"));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "held",
      answered: false,
    });
    expect(postsMade()).toBe(0);
  });

  it("'no network verdict' → ONE re-POST; if it goes live → live", async () => {
    gets.push(row("REJECTED", { extraInfo: "no network verdict after 288 attempts" }));
    gets.push(row("SEEN_MULTIPLE_NODES"));
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "live",
    });
    expect(postsMade()).toBe(1);
  });

  it("'no network verdict' → re-POST that stays provisional → PROVISIONAL wins (held, NOT answered: a node may hold it)", async () => {
    gets.push(row("REJECTED", { extraInfo: "no network verdict after 288 attempts" }));
    posts.push(received);
    // every later GET stays RECEIVED
    for (let i = 0; i < 50; i++) gets.push(row("RECEIVED"));
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 1_200 });
    expect(r).toMatchObject({ outcome: "indeterminate", answered: false, provisional: true });
    expect(postsMade()).toBe(1);
  });

  it("a REJECTED 460 intake row (earlier plain hex) → POST the EF", async () => {
    gets.push(row("REJECTED", { status: 460 }), row("SEEN_MULTIPLE_NODES"));
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "live",
    });
    expect(postsMade()).toBe(1);
  });

  it("a 404 while polling → keep polling, never a second POST", async () => {
    gets.push(NOT_FOUND, NOT_FOUND, NOT_FOUND, row("SEEN_MULTIPLE_NODES"));
    posts.push(received, received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "live",
    });
    expect(postsMade()).toBe(1);
  });

  it("RECEIVED forever → returns inside the budget, indeterminate, NOT answered", async () => {
    gets.push(NOT_FOUND);
    for (let i = 0; i < 500; i++) gets.push(row("RECEIVED"));
    posts.push(received);
    const t0 = Date.now();
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 1_200 });
    expect(Date.now() - t0).toBeLessThan(1_200);
    expect(r).toMatchObject({ outcome: "indeterminate", answered: false, provisional: true });
    expect(postsMade()).toBe(1);
  });

  it("POST 400 / 461 (bad signature) → rejected, byte-intrinsic (released as today)", async () => {
    gets.push(NOT_FOUND);
    posts.push({
      status: 400,
      body: { error: "transaction failed validation", status: 461, title: "Malformed transaction" },
    });
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "rejected",
      byteIntrinsic: true,
      answered: true,
    });
  });

  it("POST 400 / 460 → indeterminate, not answered", async () => {
    gets.push(NOT_FOUND);
    posts.push({ status: 400, body: { error: "transaction failed validation", status: 460 } });
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
  });

  it("after our POST, a non-intrinsic REJECTED read back is NOT final → indeterminate, answered", async () => {
    gets.push(NOT_FOUND, row("REJECTED", { status: 465, extraInfo: "fee too low" }));
    posts.push(received);
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 });
    expect(r).toMatchObject({ outcome: "indeterminate", answered: true });
    expect(r.byteIntrinsic).toBeUndefined();
  });

  it("an intrinsic REJECTED read back (461) stays rejected", async () => {
    gets.push(NOT_FOUND, row("REJECTED", { status: 461 }));
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "rejected",
      byteIntrinsic: true,
    });
  });
});

describe("broadcasterProvider: more first-GET and POST cases", () => {
  it("first GET: a non-intrinsic REJECTED row → indeterminate, answered, and NO POST", async () => {
    gets.push(row("REJECTED", { status: 465, extraInfo: "fee too low" }));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: true,
    });
    expect(postsMade()).toBe(0);
  });

  it("first GET: 476 or 'parent rejected' → indeterminate, NOT answered, no POST", async () => {
    gets.push(row("REJECTED", { status: 476 }));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    gets.push(row("REJECTED", { extraInfo: "parent rejected (ancestor ab)" }));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    expect(postsMade()).toBe(0);
  });

  it("POST 400 / 465 is a synchronous refusal → rejected, not intrinsic (same as ARC; H2 guards it)", async () => {
    gets.push(NOT_FOUND);
    posts.push({ status: 400, body: { error: "transaction failed validation", status: 465 } });
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "rejected",
      byteIntrinsic: false,
    });
  });

  it("'no network verdict' then an intrinsic refusal on the re-POST → still the no-verdict answer (freed at 24h, not at once)", async () => {
    gets.push(row("REJECTED", { extraInfo: "no network verdict after 288 attempts" }));
    posts.push({ status: 400, body: { error: "transaction failed validation", status: 461 } });
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: true,
    });
  });
});

describe("broadcasterProvider: what the ledger does with its answers", () => {
  it("an unconfirmed conflict keeps OUR entry held and never revives our sibling", async () => {
    const tx = await signedTx();
    const ours = tx.id("hex") as string;
    const sibling = "cd".repeat(32);
    gets.push(row("REJECTED", { status: 466, competingTxs: [sibling] }));
    competitorGets.set(sibling, NOT_FOUND);
    const answer = await broadcasterProvider.send(tx, { timeoutMs: 10_000 });

    const ledger = new SendLedger(memoryStorage(), () => 1);
    const base = {
      rawTx: "00",
      address: "1Server",
      inputs: [{ txid: "11".repeat(32), vout: 0 }],
      kind: "free_boot" as const,
      postId: 7,
      createdAt: 1,
      lastSentAt: 1,
    };
    ledger.add({ ...base, txid: ours, state: "held" });
    ledger.add({ ...base, txid: sibling, state: "pending" });
    applyOutcome(ledger, ledger.get(ours) as never, answer, { needsRecord: () => true });
    expect(ledger.get(ours)?.state).toBe("held");
    expect(ledger.get(sibling)?.state).toBe("pending"); // not revived as live
    expect(networkAnswered(answer)).toBe(true);
  });

  it("PENDING_RETRY is never 'answered', so the 24h bound can't release it", async () => {
    gets.push(row("PENDING_RETRY"));
    const answer = await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 });
    expect(networkAnswered(answer)).toBe(false);
  });
});

describe("broadcasterProvider: step 6b — only 'seen by several nodes' (or mined) is done", () => {
  it("first GET ACCEPTED or SEEN_ON_NETWORK → provisional after ONE GET, no POST, no polling", async () => {
    for (const s of ["ACCEPTED_BY_NETWORK", "SEEN_ON_NETWORK"]) {
      calls = [];
      gets.push(row(s));
      const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 });
      expect(r).toMatchObject({ outcome: "indeterminate", answered: false, provisional: true });
      expect(calls).toHaveLength(1);
    }
  });

  it("after our POST, stuck at ACCEPTED until the budget ends → provisional, not answered", async () => {
    gets.push(NOT_FOUND);
    for (let i = 0; i < 500; i++) gets.push(row("ACCEPTED_BY_NETWORK"));
    posts.push(received);
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 1_200 });
    expect(r).toMatchObject({ outcome: "indeterminate", answered: false, provisional: true });
    expect(postsMade()).toBe(1);
  });

  it("no-verdict → POST → ACCEPTED, then a 503: still PROVISIONAL (never the releasable no-verdict)", async () => {
    gets.push(
      row("REJECTED", { extraInfo: "no network verdict after 288 attempts" }),
      row("ACCEPTED_BY_NETWORK"),
      { status: 503, body: { error: "busy" } }
    );
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
      provisional: true,
    });
  });

  it("ACCEPTED, then only 404s until the budget ends: still PROVISIONAL", async () => {
    gets.push(NOT_FOUND, row("ACCEPTED_BY_NETWORK"));
    for (let i = 0; i < 500; i++) gets.push(NOT_FOUND);
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 1_200 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
      provisional: true,
    });
  });

  it("ACCEPTED, then a not-final REJECTED: held as PROVISIONAL (a node held it)", async () => {
    gets.push(NOT_FOUND, row("ACCEPTED_BY_NETWORK"), row("REJECTED", { status: 465 }));
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
      provisional: true,
    });
  });

  it("ACCEPTED, then an intrinsic REJECTED (461) stays rejected", async () => {
    gets.push(NOT_FOUND, row("ACCEPTED_BY_NETWORK"), row("REJECTED", { status: 461 }));
    posts.push(received);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "rejected",
      byteIntrinsic: true,
    });
  });

  it("a POST answered ACCEPTED straight away still waits for several nodes", async () => {
    gets.push(NOT_FOUND, row("SEEN_ON_NETWORK"), row("SEEN_MULTIPLE_NODES"));
    posts.push({ status: 202, body: { status: 202, txStatus: "ACCEPTED_BY_NETWORK" } });
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "live",
    });
  });

  it("MINED or IMMUTABLE on the first GET → live with no POST", async () => {
    for (const s of ["MINED", "IMMUTABLE"]) {
      gets.push(row(s));
      expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject(
        { outcome: "live" }
      );
    }
    expect(postsMade()).toBe(0);
  });
});

describe("broadcasterProvider: conflicts (466)", () => {
  const competitor = "cd".repeat(32);

  it("our own txid in the conflict set is NOT proof ours won → unconfirmed, indeterminate", async () => {
    const tx = await signedTx();
    gets.push(row("REJECTED", { status: 466, competingTxs: [tx.id("hex")] }));
    expect(await broadcasterProvider.send(tx, { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: true,
      competingTxs: [],
    });
    // Never looked ourselves up as a "competitor".
    expect(calls.filter((c) => c.url.endsWith(tx.id("hex") as string))).toHaveLength(1);
  });

  it("competitor not confirmed by this instance → indeterminate, answered (kept watched, never followed)", async () => {
    gets.push(row("REJECTED", { status: 466, competingTxs: [competitor] }));
    competitorGets.set(competitor, NOT_FOUND);
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: true,
      competingTxs: [],
    });
  });

  it("a competitor only ACCEPTED / SEEN once is not enough (two nodes can accept both sides)", async () => {
    gets.push(row("REJECTED", { status: 466, competingTxs: [competitor] }));
    competitorGets.set(competitor, row("SEEN_ON_NETWORK"));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "indeterminate",
      answered: true,
    });
  });

  it("competitor seen by several nodes (or mined) → conflict naming only it", async () => {
    const other = "ef".repeat(32);
    gets.push(row("REJECTED", { status: 466, competingTxs: [competitor, other] }));
    competitorGets.set(competitor, row("SEEN_MULTIPLE_NODES"));
    competitorGets.set(other, row("REJECTED", { status: 466 }));
    expect(await broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).toMatchObject({
      outcome: "conflict",
      competingTxs: [competitor],
    });
  });
});

describe("broadcasterProvider: no EF and failures", () => {
  it("no Extended Format → handed to legacy ARC unchanged, nothing sent to the Broadcaster", async () => {
    broadcastTx.mockResolvedValueOnce({ status: "success", txid: "", message: "SEEN_ON_NETWORK" });
    const r = await broadcasterProvider.send(await signedTx(false), { timeoutMs: 10_000 });
    expect(r).toMatchObject({ outcome: "live", provider: "arc" }); // ARC answered
    expect(broadcastTx).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it("a network error on the first call throws (sendOnce's catch turns any provider throw into indeterminate)", async () => {
    gets.push(new TypeError("fetch failed"));
    await expect(broadcasterProvider.send(await signedTx(), { timeoutMs: 10_000 })).rejects.toThrow(
      "fetch failed"
    );
  });

  it("an abort while polling returns the last answer (provisional → indeterminate, not answered)", async () => {
    let n = 0;
    __setBroadcasterFetchForTests(async (_url, init) => {
      n++;
      if (init?.method === "POST") return respond(received);
      if (n === 1) return respond(NOT_FOUND);
      return new Promise((_res, rej) =>
        init?.signal?.addEventListener("abort", () =>
          rej(new DOMException("aborted", "AbortError"))
        )
      );
    });
    const r = await broadcasterProvider.send(await signedTx(), { timeoutMs: 1_100 });
    expect(r).toMatchObject({ outcome: "indeterminate", answered: false });
  });

  it("a hung host is cut off at the budget (aborted), never waits past it", async () => {
    __setBroadcasterFetchForTests(
      (_url, init) =>
        new Promise((_res, rej) =>
          init?.signal?.addEventListener("abort", () =>
            rej(new DOMException("aborted", "AbortError"))
          )
        )
    );
    const t0 = Date.now();
    await expect(
      broadcasterProvider.send(await signedTx(), { timeoutMs: 1_100 })
    ).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});
