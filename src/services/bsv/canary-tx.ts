/**
 * Pure transaction builders + money guards for the broadcaster canary
 * (scripts/broadcaster-canary.mts, broadcaster step 9). NOT used by the app.
 *
 * Every tx built here pays ONLY the canary's own throwaway address (the sweep
 * is the one exception, paying the operator's chosen address), and is checked
 * before it is returned: outputs pay the expected address, the fee is capped,
 * every input carries its source tx (so it has Extended Format and the
 * Broadcaster adapter never falls back to legacy ARC).
 */

import {
  LockingScript,
  P2PKH,
  type PrivateKey,
  SatoshisPerKilobyte,
  Transaction,
  Utils,
} from "@bsv/sdk";

/** The production fee rate (wallet.ts uses 110 sat/kB). */
export const CANARY_FEE_RATE = 110;
/** Hard cap on any canary tx fee. */
export const CANARY_MAX_FEE_SATS = 2_000;
/** Size of each per-scenario coin in the fan-out. */
export const CANARY_COIN_SATS = 2_000;

export interface Coin {
  tx: Transaction; // the tx that created the output (source)
  vout: number;
}

/** Throws unless every output pays `address` (P2PKH) and the fee is within the cap. */
export function assertCanarySafe(tx: Transaction, address: string): void {
  const expected = new P2PKH().lock(address).toHex();
  for (const [i, o] of tx.outputs.entries()) {
    if (o.lockingScript.toHex() !== expected) {
      throw new Error(`canary guard: output ${i} does not pay the expected address`);
    }
    if (!o.satoshis || o.satoshis <= 0) throw new Error(`canary guard: output ${i} has no value`);
  }
  let inSats = 0;
  for (const [i, inp] of tx.inputs.entries()) {
    const src = inp.sourceTransaction;
    if (!src) throw new Error(`canary guard: input ${i} has no source tx (no Extended Format)`);
    inSats += src.outputs[inp.sourceOutputIndex]?.satoshis ?? 0;
  }
  const outSats = tx.outputs.reduce((s, o) => s + (o.satoshis ?? 0), 0);
  const fee = inSats - outSats;
  if (fee < 0) throw new Error("canary guard: outputs exceed inputs");
  if (fee > CANARY_MAX_FEE_SATS) throw new Error(`canary guard: fee ${fee} sats exceeds the cap`);
  tx.toHexEF(); // throws if any input lacks source data
}

function spend(coin: Coin, key: PrivateKey, sequence?: number) {
  return {
    sourceTransaction: coin.tx,
    sourceOutputIndex: coin.vout,
    unlockingScriptTemplate: new P2PKH().unlock(key),
    ...(sequence === undefined ? {} : { sequence }),
  };
}

async function finish(tx: Transaction, address: string): Promise<Transaction> {
  await tx.fee(new SatoshisPerKilobyte(CANARY_FEE_RATE));
  await tx.sign();
  assertCanarySafe(tx, address);
  return tx;
}

/** Scenario 1: split the funding coin into three per-scenario coins + change. */
export async function buildFanOut(
  funding: Coin,
  key: PrivateKey,
  address: string
): Promise<Transaction> {
  const tx = new Transaction();
  tx.addInput(spend(funding, key));
  for (let i = 0; i < 3; i++) {
    tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: CANARY_COIN_SATS });
  }
  tx.addOutput({ lockingScript: new P2PKH().lock(address), change: true });
  return finish(tx, address);
}

/** One coin → one output back to ourselves, `less` sats lower than a plain spend (to make distinct txs). */
async function selfSpend(
  coin: Coin,
  key: PrivateKey,
  address: string,
  less = 0,
  opts: { sequence?: number; lockTime?: number } = {}
): Promise<Transaction> {
  const value = coin.tx.outputs[coin.vout]?.satoshis ?? 0;
  const tx = new Transaction();
  if (opts.lockTime !== undefined) tx.lockTime = opts.lockTime;
  tx.addInput(spend(coin, key, opts.sequence));
  // Fixed fee well above 110 sat/kB for a ~190-byte tx, so the two halves of a
  // double spend differ only in the amount.
  tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: value - 100 - less });
  await tx.sign();
  assertCanarySafe(tx, address);
  return tx;
}

/** Scenario 2: two DIFFERENT txs spending the same coin (a double spend of our own money). */
export async function buildDoubleSpendPair(
  coin: Coin,
  key: PrivateKey,
  address: string
): Promise<{ b1: Transaction; b2: Transaction }> {
  const b1 = await selfSpend(coin, key, address, 0);
  const b2 = await selfSpend(coin, key, address, 50);
  if (b1.id("hex") === b2.id("hex")) throw new Error("canary: double-spend pair must differ");
  return { b1, b2 };
}

/** Scenario 3: parent P (spends `coin`) and child C (spends P:0). Send C first. */
export async function buildParentChild(
  coin: Coin,
  key: PrivateKey,
  address: string
): Promise<{ parent: Transaction; child: Transaction }> {
  const parent = await selfSpend(coin, key, address, 0);
  const child = await selfSpend({ tx: parent, vout: 0 }, key, address, 0);
  return { parent, child };
}

/** Scenario 4: a NON-FINAL tx: height-based lockTime in the future and a non-final sequence. */
export async function buildNonFinal(
  coin: Coin,
  key: PrivateKey,
  address: string,
  lockHeight: number
): Promise<Transaction> {
  if (!Number.isInteger(lockHeight) || lockHeight <= 0 || lockHeight >= 500_000_000) {
    throw new Error("canary: lockHeight must be a block height");
  }
  return selfSpend(coin, key, address, 0, { sequence: 0xfffffffe, lockTime: lockHeight });
}

/** Sweep: spend `coins` to `dest` (the operator's address). Fee-capped; outputs only `dest`. */
export async function buildSweep(
  coins: Coin[],
  key: PrivateKey,
  dest: string
): Promise<Transaction> {
  if (coins.length === 0) throw new Error("canary: nothing to sweep");
  const tx = new Transaction();
  for (const c of coins) tx.addInput(spend(c, key));
  tx.addOutput({ lockingScript: new P2PKH().lock(dest), change: true });
  return finish(tx, dest);
}

/** A mainnet P2PKH address: Base58Check-valid, version byte 0x00, 20-byte hash. */
export function isMainnetP2pkhAddress(address: string): boolean {
  try {
    const { prefix, data } = Utils.fromBase58Check(address) as {
      prefix: number[];
      data: number[];
    };
    return prefix.length === 1 && prefix[0] === 0 && data.length === 20;
  } catch {
    return false;
  }
}

/**
 * Is `dir` a safe place for the throwaway key? Not inside the repo and not
 * inside OneDrive (synced). Paths are compared case-insensitively (Windows).
 */
export function isSafeKeyDir(dir: string, repoRoot: string, oneDriveRoots: string[]): boolean {
  const norm = (p: string) =>
    p
      .replace(/[\\/]+$/, "")
      .replace(/\\/g, "/")
      .toLowerCase();
  const d = `${norm(dir)}/`;
  for (const root of [repoRoot, ...oneDriveRoots].filter(Boolean)) {
    if (d.startsWith(`${norm(root)}/`)) return false;
  }
  return true;
}

/** Re-exported for the script (avoids a second SDK import site). */
export { LockingScript, P2PKH, Transaction };
