/**
 * Broadcaster pre-flip gate 3: a server payment that legacy ARC already got
 * MINED, but that our ledger still holds, is re-sent through the BSV
 * Broadcaster after a flip. It must never be finalised as rejected / "spent
 * elsewhere", released, recorded twice or re-anchored. Runs the REAL adapter
 * (broadcaster-provider) over a scripted Broadcaster, and a scripted
 * WhatsOnChain. The env reader is stubbed and the selection injected.
 */
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:";
});
const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));
vi.mock("./server-broadcast-config", () => ({ applyServerBroadcastConfig: vi.fn() }));

import { db } from "@/lib/db";
import { __resetProviderSelectionForTests, setProviderSelection } from "./broadcast-provider";
import { __setBroadcasterFetchForTests } from "./broadcaster-client";
import { __setBroadcasterTimingForTests, broadcasterProvider } from "./broadcaster-provider";
import { serverLedgerFor } from "./server-ledger";
import { __setResolverTimingForTests, resolveServerSends } from "./server-resolver";
import { __setWocDepsForTests } from "./woc-fetch";

const KEY = PrivateKey.fromRandom();
const ADDR = KEY.toAddress();
const H = 60 * 60_000;
const FOREIGN = "fe".repeat(32);

function hex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function signedTx(): Promise<Transaction> {
  const src = new Transaction();
  src.addInput({
    sourceTXID: hex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never,
    sequence: 0xffffffff,
  });
  src.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: 10_000 });
  const tx = new Transaction();
  tx.addInput({
    sourceTransaction: src,
    sourceOutputIndex: 0,
    unlockingScriptTemplate: new P2PKH().unlock(KEY),
  });
  tx.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: 9_000 });
  await tx.sign();
  return tx;
}

function newPost(): number {
  return db
    .prepare("INSERT INTO posts (content, author_name, pubkey) VALUES ('p', 'anon_test', ?)")
    .run(KEY.toPublicKey().toString()).lastInsertRowid as number;
}

/** A held server payment (ARC-sent earlier), created `ageMs` ago. */
async function held(
  kind: "post_log" | "free_boot",
  ageMs: number,
  state: "held" | "live" = "held"
): Promise<{ txid: string; postId: number }> {
  const tx = await signedTx();
  const txid = tx.id("hex") as string;
  const postId = newPost();
  const at = Date.now() - ageMs;
  const ledger = serverLedgerFor(db);
  ledger.tx(() =>
    ledger.core.add({
      txid,
      rawTx: tx.toHex(),
      ef: tx.toHexEF(),
      address: ADDR,
      inputs: [{ txid: tx.inputs[0].sourceTXID as string, vout: 0 }],
      kind,
      postId,
      actor: kind === "free_boot" ? "1BoosterAddr" : undefined,
      meta:
        kind === "free_boot"
          ? JSON.stringify({
              booterName: "anon_boost",
              price: 1000,
              recipients: 1,
              payouts: [
                {
                  recipient_pubkey: "platform",
                  recipient_address: "1PlatformAddr",
                  amount_sats: 1000,
                  payout_type: "platform",
                },
              ],
            })
          : undefined,
      createdAt: at,
      lastSentAt: at,
      state,
      hadNonAnswer: true,
    })
  );
  return { txid, postId };
}

/** Make an entry due again and set its age (for a second pass). */
function ageEntry(txid: string, ageMs: number) {
  db.prepare("UPDATE server_sends SET created_at = ?, next_send_at = 0 WHERE txid = ?").run(
    Date.now() - ageMs,
    txid
  );
}

// ── Scripted Broadcaster ──
type A = { status: number; body?: unknown };
let brGets: Map<string, A[]>;
let brPosts: A[];
let brCalls: Array<{ method: string; url: string }>;
const row = (txStatus: string, extra: Record<string, unknown> = {}): A => ({
  status: 200,
  body: { txStatus, ...extra },
});
const NF: A = { status: 404, body: { error: "transaction not found" } };
const RECEIVED: A = { status: 202, body: { status: 202, txStatus: "RECEIVED" } };
function scriptGets(txid: string, ...answers: A[]) {
  brGets.set(txid, answers);
}

// ── Scripted WhatsOnChain ──
type Woc = "mined" | "mempool" | "unknown_tx" | "down";
let woc: Woc;

beforeEach(() => {
  db.exec(
    "DELETE FROM server_sends; DELETE FROM payouts; DELETE FROM bootboard; DELETE FROM boot_grants; DELETE FROM posts;"
  );
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  brGets = new Map();
  brPosts = [];
  brCalls = [];
  woc = "unknown_tx";
  setProviderSelection(broadcasterProvider, ["post_log", "free_boot"]);
  __setBroadcasterTimingForTests({ pollDelaysMs: [1, 1, 1] });
  __setResolverTimingForTests({
    resendTimeoutMs: 1_500,
    maxResendsPerPass: 3,
    passBudgetMs: 20_000,
  });
  __setBroadcasterFetchForTests(async (url, init) => {
    const method = init?.method ?? "GET";
    brCalls.push({ method, url });
    let a: A | undefined;
    if (method === "POST") a = brPosts.shift();
    else {
      const txid = url.split("/tx/")[1];
      const q = brGets.get(txid) ?? [];
      // Keep repeating the last scripted answer.
      a = q.length > 1 ? q.shift() : q[0];
    }
    a ??= NF;
    return new Response(a.body === undefined ? "" : JSON.stringify(a.body), { status: a.status });
  });
  __setWocDepsForTests({
    sleep: async () => {},
    fetch: (async (url: string) => {
      if (woc === "down") throw new TypeError("fetch failed");
      const txid = url.split("/tx/hash/")[1];
      if (woc === "unknown_tx") return new Response("not found", { status: 404 });
      const body =
        woc === "mined"
          ? { txid, blockheight: 900_000, confirmations: 3 }
          : { txid, blockheight: 0, confirmations: 0 };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as never,
  });
});
afterEach(() => {
  __resetProviderSelectionForTests();
  __setBroadcasterFetchForTests();
  __setBroadcasterTimingForTests();
  __setWocDepsForTests();
  vi.restoreAllMocks();
});

const state = (txid: string) => serverLedgerFor(db).get(txid)?.state;
const postTx = (postId: number) =>
  (db.prepare("SELECT tx_id FROM posts WHERE id = ?").get(postId) as { tx_id: string | null })
    .tx_id;
const posts = () => brCalls.filter((c) => c.method === "POST").length;

describe("gate 3: an ARC-mined, still-held payment re-sent through the Broadcaster", () => {
  it("1. GET 404 → POST → ACCEPTED (young): held; next pass (15+ min) GET-first ACCEPTED, no 2nd POST, WoC mined → recorded once", async () => {
    const { txid, postId } = await held("post_log", 60_000);
    scriptGets(txid, NF, row("ACCEPTED_BY_NETWORK"));
    brPosts.push(RECEIVED);
    woc = "mined";
    await resolveServerSends(db);
    expect(state(txid)).toBe("held"); // young + provisional: WoC not asked
    expect(posts()).toBe(1);

    ageEntry(txid, 16 * 60_000);
    const before = brCalls.length;
    await resolveServerSends(db);
    expect(posts()).toBe(1); // never re-POSTed
    expect(brCalls.length - before).toBe(1); // exactly one Broadcaster GET
    expect(state(txid)).toBe("confirmed");
    expect(postTx(postId)).toBe(txid);
  });

  it("2. a 466 naming our own txid (+ a foreign competitor it never saw) is never a conflict; WoC mined → recorded", async () => {
    const { txid, postId } = await held("post_log", 60_000);
    scriptGets(txid, row("REJECTED", { status: 466, competingTxs: [txid, FOREIGN] }));
    scriptGets(FOREIGN, NF);
    woc = "mined";
    await resolveServerSends(db);
    expect(state(txid)).toBe("confirmed");
    expect(postTx(postId)).toBe(txid);
  });

  it("2b. same, but WoC says not mined → held (answered), never rejected", async () => {
    const { txid } = await held("post_log", 60_000);
    scriptGets(txid, row("REJECTED", { status: 466, competingTxs: [txid, FOREIGN] }));
    scriptGets(FOREIGN, NF);
    woc = "mempool";
    await resolveServerSends(db);
    expect(state(txid)).toBe("held");
  });

  it("3. a real foreign winner (MINED at the instance) and ours NOT mined → conflict_foreign (ours really lost)", async () => {
    const { txid } = await held("post_log", 20 * 60_000);
    scriptGets(txid, row("REJECTED", { status: 466, competingTxs: [FOREIGN] }));
    scriptGets(FOREIGN, row("MINED"));
    woc = "unknown_tx";
    await resolveServerSends(db);
    expect(state(txid)).toBe("rejected");
  });

  it("4. a 'confirmed' foreign competitor but WoC says OURS is mined → live (the conflict is never applied)", async () => {
    const { txid, postId } = await held("post_log", 20 * 60_000);
    scriptGets(txid, row("REJECTED", { status: 466, competingTxs: [FOREIGN] }));
    scriptGets(FOREIGN, row("MINED"));
    woc = "mined";
    await resolveServerSends(db);
    expect(state(txid)).toBe("confirmed");
    expect(postTx(postId)).toBe(txid);
  });

  it("5. same as 4 but YOUNGER than 15 min → still checked, live (gap 1)", async () => {
    const { txid } = await held("post_log", 60_000);
    scriptGets(txid, row("REJECTED", { status: 466, competingTxs: [FOREIGN] }));
    scriptGets(FOREIGN, row("MINED"));
    woc = "mined";
    await resolveServerSends(db);
    expect(state(txid)).toBe("confirmed");
  });

  it("6. POST 400 461 on a young ARC-mined entry: WoC mined → live; WoC not mined → rejected", async () => {
    const a = await held("post_log", 60_000);
    scriptGets(a.txid, NF);
    brPosts.push({ status: 400, body: { error: "transaction failed validation", status: 461 } });
    woc = "mined";
    await resolveServerSends(db);
    expect(state(a.txid)).toBe("confirmed");

    const b = await held("post_log", 60_000);
    scriptGets(b.txid, NF);
    brPosts.push({ status: 400, body: { error: "transaction failed validation", status: 461 } });
    woc = "unknown_tx";
    await resolveServerSends(db);
    expect(state(b.txid)).toBe("rejected");
  });

  it("7. provisional + WhatsOnChain down + older than 24h → NEVER released", async () => {
    const { txid, postId } = await held("post_log", 25 * H);
    scriptGets(txid, row("ACCEPTED_BY_NETWORK"));
    woc = "down";
    await resolveServerSends(db);
    expect(state(txid)).toBe("held");
    expect(postTx(postId)).toBeNull();
  });

  it("8. a not-final REJECTED or an unconfirmed conflict + WhatsOnChain down + older than 24h → held, not released (gap 2)", async () => {
    const a = await held("post_log", 25 * H);
    scriptGets(a.txid, row("REJECTED", { status: 465 }));
    const b = await held("post_log", 25 * H);
    scriptGets(b.txid, row("REJECTED", { status: 466, competingTxs: [FOREIGN] }));
    scriptGets(FOREIGN, NF);
    woc = "down";
    await resolveServerSends(db);
    expect(state(a.txid)).toBe("held");
    expect(state(b.txid)).toBe("held");
  });

  it("8b. a not-final REJECTED while WoC shows the tx in the mempool (not yet mined) + 24h+ → held, not released", async () => {
    const { txid } = await held("post_log", 25 * H);
    scriptGets(txid, row("REJECTED", { status: 465 }));
    woc = "mempool";
    await resolveServerSends(db);
    expect(state(txid)).toBe("held");
  });

  it("8c. a not-final REJECTED that WoC has never seen (404) + 24h+ → released by the normal 24h bound", async () => {
    const { txid } = await held("post_log", 25 * H);
    scriptGets(txid, row("REJECTED", { status: 465 }));
    woc = "unknown_tx";
    await resolveServerSends(db);
    expect(state(txid)).toBe("released");
  });

  it("9. an entry already live is never sent to the Broadcaster; it's recorded once, even over two passes", async () => {
    const { txid, postId } = await held("post_log", 60_000, "live");
    await resolveServerSends(db);
    await resolveServerSends(db);
    expect(brCalls).toHaveLength(0);
    expect(state(txid)).toBe("confirmed");
    expect(postTx(postId)).toBe(txid);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM posts WHERE tx_id = ?").get(txid) as { n: number }).n
    ).toBe(1);
  });

  it("10. a free boost version of 1: recorded once, no ALERT", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { txid } = await held("free_boot", 20 * 60_000);
    scriptGets(txid, row("ACCEPTED_BY_NETWORK"));
    woc = "mined";
    await resolveServerSends(db);
    await resolveServerSends(db);
    expect(state(txid)).toBe("confirmed");
    expect((db.prepare("SELECT COUNT(*) AS n FROM bootboard").get() as { n: number }).n).toBe(1);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM payouts WHERE txid = ?").get(txid) as { n: number }).n
    ).toBe(1);
    expect(errors.mock.calls.some((c) => String(c[0]).includes("[OpenCook ALERT]"))).toBe(false);
  });
});
