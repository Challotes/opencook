import fs from "node:fs";
import path from "node:path";
import { P2PKH, PrivateKey, Transaction } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import {
  assertCanarySafe,
  buildDoubleSpendPair,
  buildFanOut,
  buildNonFinal,
  buildParentChild,
  buildSweep,
  CANARY_COIN_SATS,
  CANARY_MAX_FEE_SATS,
  isMainnetP2pkhAddress,
  isSafeKeyDir,
} from "./canary-tx";

const KEY = PrivateKey.fromRandom(); // throwaway, in memory only
const ADDR = KEY.toAddress();
const OTHER = PrivateKey.fromRandom().toAddress();

function fundingCoin(sats = 20_000) {
  const t = new Transaction();
  t.addInput({
    sourceTXID: "11".repeat(32),
    sourceOutputIndex: 0,
    unlockingScript: new P2PKH().lock(ADDR) as never,
    sequence: 0xffffffff,
  });
  t.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: sats });
  return { tx: t, vout: 0 };
}
const pays = (tx: Transaction, addr: string) =>
  tx.outputs.every((o) => o.lockingScript.toHex() === new P2PKH().lock(addr).toHex());
const fee = (tx: Transaction) =>
  tx.inputs.reduce(
    (s, i) => s + (i.sourceTransaction?.outputs[i.sourceOutputIndex]?.satoshis ?? 0),
    0
  ) - tx.outputs.reduce((s, o) => s + (o.satoshis ?? 0), 0);

describe("canary tx builders: money stays on the throwaway address", () => {
  it("fan-out: three per-scenario coins + change, all to itself, fee capped, has EF", async () => {
    const a = await buildFanOut(fundingCoin(), KEY, ADDR);
    expect(a.outputs.slice(0, 3).map((o) => o.satoshis)).toEqual([
      CANARY_COIN_SATS,
      CANARY_COIN_SATS,
      CANARY_COIN_SATS,
    ]);
    expect(a.outputs.length).toBe(4);
    expect(pays(a, ADDR)).toBe(true);
    expect(fee(a)).toBeGreaterThan(0);
    expect(fee(a)).toBeLessThanOrEqual(CANARY_MAX_FEE_SATS);
    expect(() => a.toHexEF()).not.toThrow();
  });

  it("double-spend pair: same input, different txs, both pay itself", async () => {
    const a = await buildFanOut(fundingCoin(), KEY, ADDR);
    const { b1, b2 } = await buildDoubleSpendPair({ tx: a, vout: 0 }, KEY, ADDR);
    expect(b1.id("hex")).not.toBe(b2.id("hex"));
    const outpoint = (t: Transaction) =>
      `${t.inputs[0].sourceTransaction?.id("hex")}:${t.inputs[0].sourceOutputIndex}`;
    expect(outpoint(b1)).toBe(outpoint(b2));
    expect(pays(b1, ADDR) && pays(b2, ADDR)).toBe(true);
  });

  it("parent/child: the child spends the parent's output", async () => {
    const a = await buildFanOut(fundingCoin(), KEY, ADDR);
    const { parent, child } = await buildParentChild({ tx: a, vout: 1 }, KEY, ADDR);
    expect(child.inputs[0].sourceTransaction?.id("hex")).toBe(parent.id("hex"));
    expect(child.inputs[0].sourceOutputIndex).toBe(0);
    expect(() => child.toHexEF()).not.toThrow();
  });

  it("non-final: height-based lockTime and a non-final sequence", async () => {
    const a = await buildFanOut(fundingCoin(), KEY, ADDR);
    const n = await buildNonFinal({ tx: a, vout: 2 }, KEY, ADDR, 2_000_000);
    expect(n.lockTime).toBe(2_000_000);
    expect(n.inputs[0].sequence).toBe(0xfffffffe);
    await expect(buildNonFinal({ tx: a, vout: 2 }, KEY, ADDR, 600_000_000)).rejects.toThrow(
      /block height/
    );
  });

  it("sweep pays ONLY the destination, fee capped", async () => {
    const a = await buildFanOut(fundingCoin(), KEY, ADDR);
    const s = await buildSweep(
      [
        { tx: a, vout: 0 },
        { tx: a, vout: 3 },
      ],
      KEY,
      OTHER
    );
    expect(pays(s, OTHER)).toBe(true);
    expect(s.outputs).toHaveLength(1);
    expect(fee(s)).toBeLessThanOrEqual(CANARY_MAX_FEE_SATS);
  });
});

describe("assertCanarySafe", () => {
  it("refuses an output to any other address", async () => {
    const t = new Transaction();
    t.addInput({
      sourceTransaction: fundingCoin().tx,
      sourceOutputIndex: 0,
      unlockingScriptTemplate: new P2PKH().unlock(KEY),
    });
    t.addOutput({ lockingScript: new P2PKH().lock(OTHER), satoshis: 19_000 });
    await t.sign();
    expect(() => assertCanarySafe(t, ADDR)).toThrow(/does not pay/);
  });

  it("refuses a fee above the cap", async () => {
    const t = new Transaction();
    t.addInput({
      sourceTransaction: fundingCoin().tx,
      sourceOutputIndex: 0,
      unlockingScriptTemplate: new P2PKH().unlock(KEY),
    });
    t.addOutput({
      lockingScript: new P2PKH().lock(ADDR),
      satoshis: 20_000 - CANARY_MAX_FEE_SATS - 1,
    });
    await t.sign();
    expect(() => assertCanarySafe(t, ADDR)).toThrow(/exceeds the cap/);
  });

  it("refuses an input without its source tx (no Extended Format)", () => {
    const t = new Transaction();
    t.addInput({
      sourceTXID: "22".repeat(32),
      sourceOutputIndex: 0,
      unlockingScript: new P2PKH().lock(ADDR) as never,
      sequence: 0xffffffff,
    });
    t.addOutput({ lockingScript: new P2PKH().lock(ADDR), satoshis: 1_000 });
    expect(() => assertCanarySafe(t, ADDR)).toThrow(/no source tx/);
  });
});

describe("addresses and key location", () => {
  it("accepts a mainnet P2PKH address only", () => {
    expect(isMainnetP2pkhAddress(ADDR)).toBe(true);
    expect(isMainnetP2pkhAddress(`${ADDR.slice(0, -1)}${ADDR.endsWith("a") ? "b" : "a"}`)).toBe(
      false
    );
    expect(isMainnetP2pkhAddress(PrivateKey.fromRandom().toAddress([0x6f]))).toBe(false); // testnet
    expect(isMainnetP2pkhAddress("not an address")).toBe(false);
  });

  it("the key directory must be outside the repo and OneDrive", () => {
    const repo = "C:\\Users\\me\\OneDrive\\Desktop\\bopen.ai";
    const od = ["C:\\Users\\me\\OneDrive"];
    expect(isSafeKeyDir("C:\\Users\\me\\.opencook-canary", repo, od)).toBe(true);
    expect(isSafeKeyDir("C:\\Users\\me\\OneDrive\\canary", repo, od)).toBe(false);
    expect(isSafeKeyDir("c:/users/ME/onedrive/desktop/bopen.ai/scripts", repo, od)).toBe(false);
    expect(isSafeKeyDir("C:\\Users\\me\\OneDriveX\\k", repo, od)).toBe(true); // prefix, not parent
  });

  it("the canary script never mentions the server key or env files", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../../scripts/broadcaster-canary.mts"),
      "utf8"
    );
    expect(src).not.toMatch(/BSV_SERVER_WIF/);
    // No `.env` FILE references (reading process.env.OneDrive* for the folder check is fine).
    expect(src).not.toMatch(/(?<!process)\.env/);
    for (const m of src.matchAll(/process\.env\.(\w+)/g)) expect(m[1]).toMatch(/^OneDrive/);
    expect(src).not.toMatch(/dotenv/);
  });
});
