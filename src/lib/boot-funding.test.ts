import { OP, P2PKH, PrivateKey, Transaction, UnlockingScript } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import { inputPushesPubkey, txFundedByPubkey } from "./boot-funding";

// Throwaway test keys — never used on mainnet.
const KEY = PrivateKey.fromRandom();
const PUB = KEY.toPublicKey().toDER("hex") as string;
const OTHER = PrivateKey.fromRandom();

async function signedTx(funders: PrivateKey[]): Promise<Transaction> {
  const p2pkh = new P2PKH();
  const tx = new Transaction();
  for (const k of funders) {
    const src = new Transaction();
    src.addOutput({
      lockingScript: p2pkh.lock(k.toPublicKey().toAddress().toString()),
      satoshis: 10_000,
    });
    tx.addInput({
      sourceTransaction: src,
      sourceOutputIndex: 0,
      unlockingScriptTemplate: p2pkh.unlock(k),
    });
  }
  tx.addOutput({
    lockingScript: p2pkh.lock(OTHER.toPublicKey().toAddress().toString()),
    satoshis: 5_000,
  });
  await tx.sign();
  // Round-trip through hex: the route sees a parsed tx, not the builder object.
  return Transaction.fromHex(tx.toHex());
}

function txWithUnlock(u: UnlockingScript): Transaction {
  const tx = new Transaction();
  tx.addInput({ sourceTXID: "a".repeat(64), sourceOutputIndex: 0, unlockingScript: u });
  tx.addOutput({
    lockingScript: new P2PKH().lock(KEY.toPublicKey().toAddress().toString()),
    satoshis: 1,
  });
  return Transaction.fromHex(tx.toHex());
}

describe("boot-funding", () => {
  it("a P2PKH input signed by the key → funded (case-insensitive hex)", async () => {
    const tx = await signedTx([KEY]);
    expect(txFundedByPubkey(tx, PUB)).toBe(true);
    expect(txFundedByPubkey(tx, PUB.toUpperCase())).toBe(true);
  });

  it("signed only by another key → not funded", async () => {
    expect(txFundedByPubkey(await signedTx([OTHER]), PUB)).toBe(false);
  });

  it("at least one of several inputs suffices", async () => {
    expect(txFundedByPubkey(await signedTx([OTHER, KEY]), PUB)).toBe(true);
  });

  it("uncompressed pubkey push of the same key → not funded", () => {
    const u = new UnlockingScript();
    u.writeBin(new Array(71).fill(0x30));
    u.writeBin(KEY.toPublicKey().encode(false) as number[]);
    expect(txFundedByPubkey(txWithUnlock(u), PUB)).toBe(false);
  });

  it.each([
    ["empty", () => new UnlockingScript()],
    [
      "single push",
      () => {
        const u = new UnlockingScript();
        u.writeBin(KEY.toPublicKey().encode(true) as number[]);
        return u;
      },
    ],
    [
      "three pushes",
      () => {
        const u = new UnlockingScript();
        u.writeOpCode(OP.OP_0);
        u.writeBin(new Array(71).fill(0x30));
        u.writeBin(KEY.toPublicKey().encode(true) as number[]);
        return u;
      },
    ],
    [
      "empty sig push (OP_0) + pubkey",
      () => {
        const u = new UnlockingScript();
        u.writeOpCode(OP.OP_0);
        u.writeBin(KEY.toPublicKey().encode(true) as number[]);
        return u;
      },
    ],
    [
      "opcodes only",
      () => {
        const u = new UnlockingScript();
        u.writeOpCode(OP.OP_1);
        u.writeOpCode(OP.OP_CHECKSIG);
        return u;
      },
    ],
  ])("odd unlock (%s) → not funded, never throws", (_l, make) => {
    expect(txFundedByPubkey(txWithUnlock(make()), PUB)).toBe(false);
  });

  it("missing unlockingScript / garbage input object → false, never throws", () => {
    expect(inputPushesPubkey({} as never, PUB)).toBe(false);
    expect(inputPushesPubkey({ unlockingScript: { chunks: null } } as never, PUB)).toBe(false);
    expect(txFundedByPubkey({ inputs: null } as never, PUB)).toBe(false);
  });
});
