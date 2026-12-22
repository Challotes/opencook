/**
 * BSV Broadcaster canary (broadcaster step 9): provoke the RARE Broadcaster
 * answers on purpose, with tiny real mainnet payments from a THROWAWAY key,
 * through OpenCook's REAL adapter, and check our classification.
 * DECISIONS "Broadcaster: a switch with the BSV Broadcaster ready but off".
 *
 * RUN IT YOURSELF, in your own terminal, from the repo root. It never reads the
 * server key or any environment file, and it never prints the throwaway key.
 *
 *   npx tsx scripts/broadcaster-canary.mts                 status: prints the canary address + balance
 *   npx tsx scripts/broadcaster-canary.mts --run           run the scenarios (resumable)
 *   npx tsx scripts/broadcaster-canary.mts --finish4       later: resend the non-final tx once valid
 *   npx tsx scripts/broadcaster-canary.mts --sweep <addr>  preview sending what's left to <addr>
 *   npx tsx scripts/broadcaster-canary.mts --sweep <addr> --confirm   actually send it
 *   option: --dir <folder>  (default: <your home>\.opencook-canary; never inside the repo or OneDrive)
 *
 * Funding: send ~20,000 sats (about 1 cent) to the printed address from any
 * wallet, wait for it to show, then --run. Every scenario pays ONLY the canary
 * address (fee-capped), so the money can only come back to you via --sweep.
 *
 * Scenarios (in this order, each on its own coin):
 *   1. fan-out: funding → 3 small coins + change; expect live (seen by several nodes)
 *   4. non-final (future lockTime): expect refused as 476 → indeterminate, NOT answered
 *   2. double spend: B1 then B2 on the same coin; B2 must never be live
 *   3. child before parent: C first → held / provisional; then P; C should go live (≤15 min)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PrivateKey } from "@bsv/sdk";
import type { ClassifiedBroadcast } from "../src/lib/broadcast-outcome";
import { broadcasterProvider } from "../src/services/bsv/broadcaster-provider";
import {
  buildDoubleSpendPair,
  buildFanOut,
  buildNonFinal,
  buildParentChild,
  buildSweep,
  type Coin,
  isMainnetP2pkhAddress,
  isSafeKeyDir,
  Transaction,
} from "../src/services/bsv/canary-tx";

// ── Never leak anything: errors print their message only. ──
process.on("uncaughtException", (e) => {
  console.error(`canary error: ${e instanceof Error ? e.message : "unknown"}`);
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  console.error(`canary error: ${e instanceof Error ? e.message : "unknown"}`);
  process.exit(1);
});

const WOC = "https://api.whatsonchain.com/v1/bsv/main";
const MIN_FUNDING_SATS = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Arguments + key folder ──
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.resolve(value("--dir") ?? path.join(os.homedir(), ".opencook-canary"));
const oneDrive = [
  process.env.OneDrive,
  process.env.OneDriveConsumer,
  process.env.OneDriveCommercial,
].filter((p): p is string => typeof p === "string" && p.length > 0);
if (!isSafeKeyDir(dir, repoRoot, oneDrive)) {
  console.error("Refusing: the canary folder must be outside the project and outside OneDrive.");
  process.exit(1);
}
fs.mkdirSync(dir, { recursive: true });
const keyFile = path.join(dir, "key.wif");
const journalFile = path.join(dir, "journal.json");

/** Load the throwaway key, or create it ONCE (never overwritten). */
function loadKey(): PrivateKey {
  if (fs.existsSync(keyFile)) return PrivateKey.fromWif(fs.readFileSync(keyFile, "utf8").trim());
  const k = PrivateKey.fromRandom();
  fs.writeFileSync(keyFile, k.toWif(), { flag: "wx" }); // fails if it appeared meanwhile
  return k;
}
const key = loadKey();
const address = key.toAddress();

// ── Journal: every tx is saved BEFORE it is sent, so a rerun re-sends the same bytes. ──
type Step = { ef: string; txid: string; result?: string };
interface Journal {
  funding?: { txid: string; vout: number };
  fanOut?: Step;
  nonFinal?: Step & { lockHeight: number };
  b1?: Step;
  b2?: Step;
  parent?: Step;
  child?: Step;
  report: Array<{ scenario: string; expect: string; got: string; verdict: string }>;
}
const journal: Journal = fs.existsSync(journalFile)
  ? (JSON.parse(fs.readFileSync(journalFile, "utf8")) as Journal)
  : { report: [] };
const save = () => fs.writeFileSync(journalFile, JSON.stringify(journal, null, 2));
const stepOf = (tx: Transaction): Step => ({ ef: tx.toHexEF(), txid: tx.id("hex") as string });
const txOf = (s: Step) => Transaction.fromHexEF(s.ef);

// ── WhatsOnChain reads ──
async function woc(pathname: string): Promise<Response> {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${WOC}${pathname}`);
    if (r.status !== 429 && r.status < 500) return r;
    await sleep(1500 * (i + 1));
  }
  throw new Error("WhatsOnChain is busy; try again in a minute");
}
async function unspent(): Promise<
  Array<{ tx_hash: string; tx_pos: number; value: number; height: number }>
> {
  const r = await woc(`/address/${address}/unspent`);
  const j = (await r.json()) as unknown;
  return Array.isArray(j) ? (j as never) : [];
}
async function txFromWoc(txid: string): Promise<Transaction> {
  const r = await woc(`/tx/${txid}/hex`);
  if (!r.ok) throw new Error(`could not read tx ${txid.slice(0, 12)}… from WhatsOnChain`);
  return Transaction.fromHex((await r.text()).trim());
}
async function tipHeight(): Promise<number> {
  const r = await woc("/chain/info");
  const j = (await r.json()) as { blocks?: number };
  if (!j.blocks) throw new Error("could not read the chain height");
  return j.blocks;
}

// ── Sending through the REAL adapter ──
function describe(c: ClassifiedBroadcast): string {
  return `${c.provisional ? "provisional" : c.outcome} (answered=${c.answered === true}, code=${c.code || "-"})`;
}
async function send(tx: Transaction): Promise<ClassifiedBroadcast> {
  const c = await broadcasterProvider.send(tx, { timeoutMs: 20_000 });
  if (c.provider !== "broadcaster") {
    throw new Error("the adapter fell back to legacy ARC (no Extended Format); scenario invalid");
  }
  return c;
}
/** Re-check (GET-first; no re-POST of a known tx) until `done` or the time runs out. */
async function waitFor(
  tx: Transaction,
  done: (c: ClassifiedBroadcast) => boolean,
  minutes: number
): Promise<ClassifiedBroadcast> {
  const until = Date.now() + minutes * 60_000;
  let c = await send(tx);
  while (!done(c) && Date.now() < until) {
    await sleep(30_000);
    c = await send(tx);
  }
  return c;
}
function report(scenario: string, expect: string, got: string, pass: boolean | "finding") {
  const verdict = pass === "finding" ? "FINDING" : pass ? "PASS" : "FAIL";
  journal.report = journal.report.filter((r) => r.scenario !== scenario);
  journal.report.push({ scenario, expect, got, verdict });
  save();
  console.log(`  ${verdict}  ${scenario}: ${got}`);
}
const isLive = (c: ClassifiedBroadcast) => c.outcome === "live" || c.outcome === "already_known";
/** A step that already has a verdict is not re-run (a rerun must not overwrite earlier results). */
function already(scenario: string): boolean {
  const r = journal.report.find((x) => x.scenario === scenario);
  if (r) console.log(`  ${r.verdict}  ${scenario}: ${r.got}  (recorded earlier)`);
  return r !== undefined;
}
const passed = (scenario: string) =>
  journal.report.some((x) => x.scenario === scenario && x.verdict === "PASS");

// ── Commands ──
async function status() {
  const coins = await unspent();
  const total = coins.reduce((s, c) => s + c.value, 0);
  console.log(`Canary address: ${address}`);
  console.log(`Folder:         ${dir}`);
  console.log(`Balance:        ${total} sats in ${coins.length} coin(s)`);
  if (journal.report.length) {
    console.log("\nResults so far:");
    for (const r of journal.report) console.log(`  ${r.verdict}  ${r.scenario}: ${r.got}`);
  }
  if (total < MIN_FUNDING_SATS && !journal.fanOut) {
    console.log(`\nNext: send about 20,000 sats to ${address}, then run with --run`);
  }
}

async function run() {
  // 1. Fan-out
  if (!journal.fanOut) {
    const coins = (await unspent()).filter((c) => c.value >= MIN_FUNDING_SATS);
    if (coins.length === 0) {
      console.log(`No funding coin of at least ${MIN_FUNDING_SATS} sats yet at ${address}.`);
      return;
    }
    const f = coins[0];
    journal.funding = { txid: f.tx_hash, vout: f.tx_pos };
    const a = await buildFanOut({ tx: await txFromWoc(f.tx_hash), vout: f.tx_pos }, key, address);
    journal.fanOut = stepOf(a);
    save();
  }
  const fan = txOf(journal.fanOut);
  console.log("Scenario 1 — fan-out (normal payment)");
  if (!passed("1 normal payment")) {
    const r1 = await waitFor(fan, isLive, 10);
    report("1 normal payment", "live (seen by several nodes)", describe(r1), isLive(r1));
    if (!isLive(r1)) {
      console.log("Stopping: the fan-out isn't settled yet. Run --run again in a few minutes.");
      return;
    }
  } else already("1 normal payment");
  const coin = (vout: number): Coin => ({ tx: fan, vout });

  // 4. Non-final
  console.log("Scenario 4 — not valid yet (future lockTime)");
  if (!journal.nonFinal) {
    const lockHeight = (await tipHeight()) + 3;
    const n = await buildNonFinal(coin(2), key, address, lockHeight);
    journal.nonFinal = { ...stepOf(n), lockHeight };
    save();
  }
  if (!already("4 not valid yet")) {
    const r4 = await send(txOf(journal.nonFinal));
    report(
      "4 not valid yet",
      "refused (476) → indeterminate, NOT answered",
      describe(r4),
      r4.outcome === "indeterminate" && r4.answered === false && r4.code === "476"
    );
  }

  // 2. Double spend
  console.log("Scenario 2 — double spend");
  if (!journal.b1 || !journal.b2) {
    const { b1, b2 } = await buildDoubleSpendPair(coin(0), key, address);
    journal.b1 = stepOf(b1);
    journal.b2 = stepOf(b2);
    save();
  }
  if (!passed("2a first spend")) {
    const rb1 = await waitFor(txOf(journal.b1), isLive, 10);
    report("2a first spend", "live", describe(rb1), isLive(rb1));
    if (!isLive(rb1)) {
      console.log("Stopping: the first spend isn't settled yet. Run --run again in a few minutes.");
      return;
    }
  } else already("2a first spend");
  if (!already("2b second spend (same coin)")) {
    const rb2 = await waitFor(
      txOf(journal.b2),
      (c) => !c.provisional && c.outcome !== "indeterminate",
      3
    );
    const b2Ok =
      !isLive(rb2) &&
      (rb2.outcome === "conflict" || (rb2.outcome === "indeterminate" && rb2.answered === true));
    report(
      "2b second spend (same coin)",
      "never live; conflict [first spend] or held-and-answered",
      describe(rb2) +
        (rb2.competingTxs.length ? ` competing=${rb2.competingTxs[0].slice(0, 12)}…` : ""),
      isLive(rb2) ? false : b2Ok ? true : "finding"
    );
  }

  // 3. Child before parent
  console.log("Scenario 3 — payment sent before the one it depends on (takes up to ~15 min)");
  if (!journal.parent || !journal.child) {
    const { parent, child } = await buildParentChild(coin(1), key, address);
    journal.parent = stepOf(parent); // saved FIRST, so a crash can still send it
    journal.child = stepOf(child);
    save();
  }
  if (!already("3a child first")) {
    const rc1 = await send(txOf(journal.child));
    const heldOk =
      rc1.answered === false &&
      (rc1.provisional === true || rc1.outcome === "held" || rc1.outcome === "indeterminate");
    report(
      "3a child first",
      "held / still settling, NOT answered (never rejected or live)",
      describe(rc1),
      isLive(rc1) || rc1.outcome === "rejected" || rc1.outcome === "conflict"
        ? false
        : heldOk
          ? true
          : "finding"
    );
  }
  if (!passed("3b parent")) {
    const rp = await waitFor(txOf(journal.parent), isLive, 10);
    report("3b parent", "live", describe(rp), isLive(rp));
  } else already("3b parent");
  if (!passed("3c child after parent")) {
    const rc2 = await waitFor(txOf(journal.child), isLive, 15);
    report(
      "3c child after parent",
      "live within 15 min",
      describe(rc2),
      isLive(rc2) ? true : "finding"
    );
  } else already("3c child after parent");

  console.log("\nDone. Paste the table above (it contains no key). Later:");
  console.log(
    `  after block ${journal.nonFinal.lockHeight}: --finish4   then: --sweep <your address>`
  );
}

async function finish4() {
  if (!journal.nonFinal) throw new Error("scenario 4 hasn't run yet");
  const tip = await tipHeight();
  if (tip < journal.nonFinal.lockHeight) {
    console.log(
      `Not yet: tip ${tip} < lock height ${journal.nonFinal.lockHeight}. Try again later.`
    );
    return;
  }
  const r = await waitFor(txOf(journal.nonFinal), isLive, 10);
  report("4b not valid yet → now valid", "live", describe(r), isLive(r));
}

async function sweep(dest: string | undefined) {
  if (!dest || !isMainnetP2pkhAddress(dest))
    throw new Error("give a valid mainnet address to --sweep");
  // If the child (scenario 3) isn't confirmed live, the Broadcaster may still
  // be re-trying it: leave the coin it spends (parent output 0) alone and
  // sweep everything else, so the rest is never stuck.
  const childCoin =
    journal.parent && journal.child && !passed("3c child after parent")
      ? `${journal.parent.txid}:0`
      : null;
  // WhatsOnChain can list a coin twice, and keeps listing a coin after one of
  // OUR unconfirmed payments spent it. Drop duplicates and every coin a
  // journaled canary tx already spends, or the sweep would be invalid.
  const spentByUs = new Set<string>();
  for (const step of [
    journal.fanOut,
    journal.nonFinal,
    journal.b1,
    journal.b2,
    journal.parent,
    journal.child,
  ]) {
    if (!step) continue;
    for (const inp of txOf(step).inputs) {
      spentByUs.add(
        // A tx parsed from EF only carries its source OUTPUTS (not whole source
        // txs), so the source txid must come from the input itself.
        `${inp.sourceTXID}:${inp.sourceOutputIndex}`
      );
    }
  }
  const seenCoins = new Set<string>();
  const coins = (await unspent()).filter((c) => {
    const k = `${c.tx_hash}:${c.tx_pos}`;
    if (k === childCoin || spentByUs.has(k) || seenCoins.has(k)) return false;
    seenCoins.add(k);
    return true;
  });
  if (childCoin)
    console.log("Leaving the scenario-3 child's coin alone (it may still be retried).");
  if (coins.length === 0) {
    console.log("Nothing to sweep.");
    return;
  }
  const sources: Coin[] = [];
  for (const c of coins) sources.push({ tx: await txFromWoc(c.tx_hash), vout: c.tx_pos });
  const tx = await buildSweep(sources, key, dest);
  const total = coins.reduce((s, c) => s + c.value, 0);
  const out = tx.outputs[0].satoshis ?? 0;
  console.log(
    `Sweep: ${coins.length} coin(s), ${total} sats → ${out} sats to ${dest} (fee ${total - out}).`
  );
  if (!flag("--confirm")) {
    console.log("Preview only. Add --confirm to send it.");
    return;
  }
  const r = await waitFor(tx, isLive, 10);
  console.log(`Sweep ${describe(r)} txid ${tx.id("hex")}`);
}

async function main() {
  if (flag("--run")) await run();
  else if (flag("--finish4")) await finish4();
  else if (flag("--sweep")) await sweep(value("--sweep"));
  else await status();
}
main().catch((e) => {
  console.error(`canary error: ${e instanceof Error ? e.message : "unknown"}`);
  // --debug: the stack trace (file/line only; never key material).
  if (flag("--debug") && e instanceof Error && e.stack) {
    console.error(e.stack.split("\n").slice(1, 8).join("\n"));
  }
  process.exit(1);
});
