/**
 * Operator release tool (scripts/release-send.mjs, Batch C — a MUST from the
 * design review): dry run by default, refuses live/confirmed entries, releases
 * one held/pending entry only with an explicit apply. Real orchestrator + real
 * schema; ARC and WhatsOnChain mocked; throwaway keys.
 */

import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import { db } from "@/lib/db";
import { executeBoot } from "@/services/fairness/boot-orchestrator";
import { ackSend, releaseSend } from "../../../scripts/release-send.mjs";
import { serverLedgerFor } from "./server-ledger";
import { __resetWalletForTests, __setWalletTimingForTests } from "./wallet";
import { __setWocDepsForTests } from "./woc-fetch";

const SERVER = PrivateKey.fromRandom();
const SERVER_ADDR = SERVER.toPublicKey().toAddress().toString();
const BOOSTER = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const BOOSTER_2 = PrivateKey.fromRandom().toPublicKey().toAddress().toString();
const SUCCESS = { status: "success", txid: "", message: "SEEN_ON_NETWORK" };
const ORPHAN = { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL", description: "orphan" };

let woc: Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>;
let txHex: Map<string, string>;

function randomHex32(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function addFunding(sats: number): void {
  const t = new Transaction();
  t.addInput({
    sourceTXID: randomHex32(),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(SERVER_ADDR) as never, // placeholder; never validated
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(SERVER_ADDR), satoshis: sats });
  const id = t.id("hex") as string;
  txHex.set(id, t.toHex());
  woc.push({ tx_hash: id, tx_pos: 0, value: sats, height: 800_000 });
}

function insertPost(): number {
  const pk = PrivateKey.fromRandom().toPublicKey().toString();
  return db
    .prepare(
      "INSERT INTO posts (content, author_name, signature, pubkey) VALUES (?, 'anon_op00', 'sig', ?)"
    )
    .run(`post ${Math.random()}`, pk).lastInsertRowid as number;
}

const ledger = () => serverLedgerFor(db);
const savedEnv = { ...process.env };

beforeEach(() => {
  process.env.BSV_SERVER_WIF = SERVER.toWif(); // throwaway test key
  delete process.env.BSV_WALLET_SPEND_DISABLED;
  __setWocDepsForTests({ sleep: async () => {} }); // no real WoC backoff waits
  __resetWalletForTests();
  __setWalletTimingForTests({ orphanRetries: 1, orphanRetryDelayMs: 0, broadcastTimeoutMs: 50 });
  for (const t of ["payouts", "bootboard", "boot_grants", "server_sends", "posts"]) {
    db.exec(`DELETE FROM ${t}`);
  }
  woc = [];
  txHex = new Map();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/unspent")) return new Response(JSON.stringify(woc), { status: 200 });
    const m = url.match(/\/tx\/([0-9a-f]{64})\/hex$/);
    const hex = m ? txHex.get(m[1]) : undefined;
    return hex ? new Response(hex, { status: 200 }) : new Response("nf", { status: 404 });
  }) as typeof fetch;
  broadcastTx.mockReset();
});

afterEach(() => {
  __setWocDepsForTests();
  process.env = { ...savedEnv };
});

describe("operator release tool (scripts/release-send.mjs)", () => {
  it("dry run by default; refuses live/confirmed; releases a held entry only with apply", async () => {
    addFunding(50_000);
    addFunding(40_000);
    broadcastTx.mockResolvedValue(ORPHAN);
    const held = await executeBoot(db, insertPost(), BOOSTER, "anon_boost");
    broadcastTx.mockResolvedValue(SUCCESS);
    const live = await executeBoot(db, insertPost(), BOOSTER_2, "anon_two");
    const liveTxid = live.txid as string;
    const heldTxid = held.txid as string;

    expect(releaseSend(db, liveTxid, { apply: true })).toMatchObject({
      ok: false,
      released: false,
    });
    expect(ledger().get(liveTxid)?.state).toBe("confirmed");
    ledger().setState(liveTxid, "live");
    const refusedLive = releaseSend(db, liveTxid, { apply: true });
    expect(refusedLive.ok).toBe(false);
    expect(refusedLive.message).toMatch(/REFUSED/);
    expect(ledger().get(liveTxid)?.state).toBe("live");

    const dry = releaseSend(db, heldTxid);
    expect(dry).toMatchObject({ ok: true, released: false });
    expect(ledger().get(heldTxid)?.state).toBe("held");

    const done = releaseSend(db, heldTxid, { apply: true });
    expect(done).toMatchObject({ ok: true, released: true });
    expect(ledger().get(heldTxid)?.state).toBe("released");
    expect(releaseSend(db, heldTxid, { apply: true }).ok).toBe(false); // already final
    // A tool release is acknowledged automatically (the operator doesn't page themselves).
    expect(ledger().healthCounts()).toMatchObject({
      releasedFreeBoostLast24h: 1,
      releasedFreeBoostUnacked: 0,
    });
  });
});

describe("operator ack (release-send.mjs --ack)", () => {
  it("dry run by default; acks one final entry with apply; refuses unresolved entries", async () => {
    addFunding(50_000);
    addFunding(40_000);
    broadcastTx.mockResolvedValue(ORPHAN);
    const held = (await executeBoot(db, insertPost(), BOOSTER, "anon_boost")).txid as string;
    broadcastTx.mockResolvedValue(SUCCESS);
    const live = (await executeBoot(db, insertPost(), BOOSTER_2, "anon_two")).txid as string;
    // Simulate the resolver giving up on recording it (24h bound).
    ledger().setState(live, "confirmed", { unrecorded: true });
    db.prepare("UPDATE server_sends SET last_sent_at = ? WHERE txid = ?").run(Date.now(), live);
    expect(ledger().healthCounts().unrecordedFreeBoostUnacked).toBe(1);

    expect(ackSend(db, held, { apply: true })).toMatchObject({ ok: false, acked: false });
    const dry = ackSend(db, live);
    expect(dry).toMatchObject({ ok: true, acked: false });
    expect(ledger().healthCounts().unrecordedFreeBoostUnacked).toBe(1);

    expect(ackSend(db, live, { apply: true })).toMatchObject({ ok: true, acked: true });
    expect(ledger().healthCounts()).toMatchObject({
      unrecordedFreeBoostUnacked: 0,
      unrecordedLast24h: 1,
    });
    expect(ackSend(db, "nothex").ok).toBe(false);
  });
});
