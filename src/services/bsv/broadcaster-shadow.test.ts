import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx, shadowSend } = vi.hoisted(() => ({
  broadcastTx: vi.fn(),
  shadowSend: vi.fn(),
}));
vi.mock("./broadcast", () => ({ broadcastTx }));
vi.mock("./broadcaster-provider", () => ({
  broadcasterProvider: { name: "broadcaster", send: shadowSend },
}));

import { __resetProviderSelectionForTests, setProviderSelection } from "./broadcast-provider";
import {
  __resetShadowForTests,
  __setShadowTimingForTests,
  shadowAfterArcSuccess,
  shadowSnapshot,
} from "./broadcaster-shadow";

const KEY = PrivateKey.fromRandom();
async function signedTx(withSource = true): Promise<Transaction> {
  const src = new Transaction();
  src.addInput({
    sourceTXID: Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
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
  return withSource ? tx : Transaction.fromHex(tx.toHex());
}

const flush = () => new Promise((r) => setTimeout(r, 5));
const answer = (over: Record<string, unknown> = {}) => ({
  outcome: "live",
  answered: true,
  provider: "broadcaster",
  competingTxs: [],
  code: "SEEN_MULTIPLE_NODES",
  description: "a description that must never be shown",
  ...over,
});

beforeEach(() => {
  __resetShadowForTests();
  __resetProviderSelectionForTests();
  shadowSend.mockReset();
  broadcastTx.mockReset();
  process.env.BSV_BROADCASTER_SHADOW = "1";
});
afterEach(() => {
  delete process.env.BSV_BROADCASTER_SHADOW;
  __resetProviderSelectionForTests();
});

describe("shadow mode: when it runs", () => {
  it("OFF by default: nothing is sent", async () => {
    delete process.env.BSV_BROADCASTER_SHADOW;
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    expect(shadowSend).not.toHaveBeenCalled();
    expect(shadowSnapshot().enabled).toBe(false);
  });

  it("ON: the SAME tx goes to the Broadcaster once, after an ARC live / already_known", async () => {
    shadowSend.mockResolvedValue(answer());
    const tx = await signedTx();
    shadowAfterArcSuccess(tx, "post_log", "live");
    const tx2 = await signedTx();
    shadowAfterArcSuccess(tx2, "free_boot", "already_known");
    await flush();
    expect(shadowSend).toHaveBeenCalledTimes(2);
    expect(shadowSend.mock.calls[0][0]).toBe(tx);
    expect(shadowSnapshot()).toMatchObject({ enabled: true, sent: 2, byOutcome: { live: 2 } });
  });

  it("skipped: ARC didn't accept it, a browser kind, or a kind already on the Broadcaster", async () => {
    shadowAfterArcSuccess(await signedTx(), "post_log", "held");
    shadowAfterArcSuccess(await signedTx(), "post_log", "indeterminate");
    shadowAfterArcSuccess(await signedTx(), "boot", "live");
    shadowAfterArcSuccess(await signedTx(), "consolidation", "live");
    setProviderSelection({ name: "broadcaster", send: vi.fn() } as never, ["post_log"]);
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    expect(shadowSend).not.toHaveBeenCalled();
  });

  it("no Extended Format: skipped BEFORE the adapter (no hidden second ARC send)", async () => {
    shadowAfterArcSuccess(await signedTx(false), "post_log", "live");
    await flush();
    expect(shadowSend).not.toHaveBeenCalled();
    expect(broadcastTx).not.toHaveBeenCalled();
    expect(shadowSnapshot().skipped.noEf).toBe(1);
  });

  it("the same txid is shadowed only once", async () => {
    shadowSend.mockResolvedValue(answer());
    const tx = await signedTx();
    shadowAfterArcSuccess(tx, "post_log", "live");
    shadowAfterArcSuccess(tx, "post_log", "live");
    await flush();
    expect(shadowSend).toHaveBeenCalledTimes(1);
    expect(shadowSnapshot().skipped.dup).toBe(1);
  });

  it("at most 3 in flight; the 4th is skipped as busy", async () => {
    shadowSend.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 4; i++) shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    expect(shadowSend).toHaveBeenCalledTimes(3);
    expect(shadowSnapshot()).toMatchObject({ inFlight: 3, skipped: { busy: 1 } });
  });
});

describe("shadow mode: safety", () => {
  it("returns immediately: the caller never waits for the Broadcaster", async () => {
    shadowSend.mockImplementation(() => new Promise(() => {}));
    const t0 = Date.now();
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    expect(Date.now() - t0).toBeLessThan(50);
  });

  it("a rejected / throwing adapter is counted as an error, never unhandled", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      shadowSend.mockRejectedValueOnce(new Error("network down"));
      shadowAfterArcSuccess(await signedTx(), "post_log", "live");
      shadowSend.mockImplementationOnce(() => {
        throw new Error("sync throw");
      });
      shadowAfterArcSuccess(await signedTx(), "post_log", "live");
      // An answer whose fields throw when read (record must not leak it).
      shadowSend.mockResolvedValueOnce(
        Object.defineProperty({}, "provisional", {
          get() {
            throw new Error("boom");
          },
        })
      );
      shadowAfterArcSuccess(await signedTx(), "post_log", "live");
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
      expect(shadowSnapshot().byOutcome.error).toBe(2);
      expect(shadowSnapshot().inFlight).toBe(0);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a slot never sticks: the hard cut-off frees it and counts a timeout", async () => {
    __setShadowTimingForTests({ hardCutoffMs: 20 });
    shadowSend.mockImplementation(() => new Promise(() => {}));
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await new Promise((r) => setTimeout(r, 60));
    expect(shadowSnapshot()).toMatchObject({ inFlight: 0, byOutcome: { timeout: 1 } });
  });

  it("a 429 pauses shadowing for 10 minutes", async () => {
    shadowSend.mockResolvedValueOnce(
      answer({ outcome: "indeterminate", answered: false, code: "429" })
    );
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    expect(shadowSend).toHaveBeenCalledTimes(1);
    const snap = shadowSnapshot();
    expect(snap.rateLimited).toBe(1);
    expect(snap.skipped.paused).toBe(1);
    expect(snap.pausedUntil).not.toBeNull();
  });

  it("provisional answers get their own bucket", async () => {
    shadowSend.mockResolvedValueOnce(
      answer({
        outcome: "indeterminate",
        answered: false,
        provisional: true,
        code: "ACCEPTED_BY_NETWORK",
      })
    );
    shadowAfterArcSuccess(await signedTx(), "post_log", "live");
    await flush();
    expect(shadowSnapshot().byOutcome).toEqual({ provisional: 1 });
  });

  it("the de-dup set is capped at 200 (oldest forgotten)", async () => {
    shadowSend.mockResolvedValue(answer());
    // Lightweight stand-ins: only toHexEF() and id() are used before the send.
    const fake = (n: number) =>
      ({ toHexEF: () => "ef", id: () => n.toString(16).padStart(64, "0") }) as never;
    shadowAfterArcSuccess(fake(0), "post_log", "live");
    await flush();
    for (let i = 1; i <= 200; i++) {
      shadowAfterArcSuccess(fake(i), "post_log", "live");
      if (i % 3 === 0) await flush(); // keep in-flight under the cap of 3
    }
    await flush();
    // txid 0 has been evicted, so it is shadowed again (not a dup).
    shadowAfterArcSuccess(fake(0), "post_log", "live");
    await flush();
    expect(shadowSnapshot().skipped.dup).toBe(0);
    expect(shadowSend).toHaveBeenCalledTimes(202);
  });

  it("byCode keeps at most 32 keys; the rest go to OTHER", async () => {
    for (let i = 0; i < 40; i++) {
      shadowSend.mockResolvedValueOnce(answer({ code: `CODE_${i}` }));
      shadowAfterArcSuccess(await signedTx(), "post_log", "live");
      await flush();
    }
    const codes = shadowSnapshot().byCode;
    expect(Object.keys(codes).length).toBeLessThanOrEqual(33);
    expect(codes.OTHER).toBeGreaterThan(0);
  });

  it("the snapshot is safe to publish: sanitized codes, no txids, no free text, rounded ms", async () => {
    const tx = await signedTx();
    shadowSend.mockResolvedValueOnce(answer({ code: "SEEN<script>alert(1)</script>" }));
    shadowAfterArcSuccess(tx, "post_log", "live");
    await flush();
    const snap = shadowSnapshot();
    const json = JSON.stringify(snap);
    expect(snap.byCode).toEqual({ OTHER: 1 });
    expect(json).not.toContain(tx.id("hex") as string);
    expect(json).not.toContain("description");
    expect(json).not.toContain("<script>");
    expect(snap.recent[0].ms % 100).toBe(0);
    expect(snap.recent[0].at % 60_000).toBe(0);
  });
});
