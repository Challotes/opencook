/**
 * Server-side BSV wallet (free boosts + post logging), on the shared send
 * ledger (Batch C — DECISIONS "Server wallet adopts the send ledger (Batch C)").
 *
 * Rule: a signed payment owns its coins; never rebuild it, resend the same tx.
 *   build + sign → ledger entry (one IMMEDIATE txn, with the caller's `commit`)
 *   → broadcast → classify → shared `applyOutcome` (send-flow.ts)
 * Held / indeterminate / timed-out payments stay in the ledger with their
 * inputs reserved; the server resolver (server-resolver.ts) re-sends the SAME
 * bytes and records them once live. Nothing here ever rebuilds a payment that
 * was handed to the broadcaster.
 *
 * Coin selection reads the ledger (survives restarts; no in-memory coin sets):
 *   - outpoints reserved by any ledger entry are never selectable;
 *   - 0-conf chaining only on our OWN change, and only of live/confirmed
 *     entries (never of a pending/held tx);
 *   - any other coin (WhatsOnChain) only once CONFIRMED (`height > 0`): users'
 *     paid-boost platform shares and operator top-ups wait one block. This also
 *     covers a free boost's own platform share: it pays the server address but
 *     is not change, so it is spendable after one confirmation.
 *
 * A promise-based mutex serialises sends in this process; the ledger's
 * IMMEDIATE transactions guard against a second process (redeploy overlap).
 */

import { type LockingScript, P2PKH, PrivateKey, SatoshisPerKilobyte, Transaction } from "@bsv/sdk";
import { recordArcClassified } from "@/lib/arc-status-stats";
import { processGlobal } from "@/lib/process-global";
import { activeProvider } from "./broadcast-provider";
import { shadowAfterArcSuccess } from "./broadcaster-shadow";
import { sendWithOrphanResend } from "./send-flow";
import { outpointKey, type SendEntry } from "./send-ledger";
import { applyServerBroadcastConfig } from "./server-broadcast-config";
import { getServerLedger, type ServerLedger } from "./server-ledger";
import { wocGetText } from "./woc-fetch";

let _serverKey: PrivateKey | null = null;

// ── Transaction Mutex ──────────────────────────────────────────
// Only one send (or resolver resend pass) executes at a time. Others queue.
// Process-wide (lib/process-global.ts): the server-action layer (createPost /
// bootPost) and the route-handler layer (GET /api/posts → resolver + sweep)
// load separate copies of this module in production; a module-level chain gave
// each layer its OWN mutex. The ledger's IMMEDIATE transactions kept that from
// ever double-spending a coin, but the intended in-process serialisation is one
// mutex, so it lives on globalThis.
const _mutex = processGlobal("walletMutex", () => ({ chain: Promise.resolve() as Promise<void> }));

function acquireTxMutex(): Promise<() => void> {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Capture the current end of the chain as our "wait" point
  const ticket = _mutex.chain.then(() => {});
  // Extend the chain: next caller waits until we call release()
  _mutex.chain = _mutex.chain.then(() => gate);
  // When the previous operation finishes, hand back the release function
  return ticket.then(() => release);
}

/** Run `fn` holding the wallet mutex (shared with the server resolver). */
export async function withWalletMutex<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireTxMutex();
  try {
    return await fn();
  } finally {
    release();
  }
}

function getServerKey(): PrivateKey | null {
  if (_serverKey) return _serverKey;
  const wif = process.env.BSV_SERVER_WIF;
  if (!wif) return null;
  try {
    _serverKey = PrivateKey.fromWif(wif);
    return _serverKey;
  } catch (e) {
    console.error("OpenCook: invalid BSV_SERVER_WIF", e);
    return null;
  }
}

export function getServerAddress(): string | null {
  const key = getServerKey();
  if (!key) return null;
  return key.toPublicKey().toAddress().toString();
}

/**
 * Phase 2 Build C — server-wallet kill-switch. When BSV_WALLET_SPEND_DISABLED is
 * truthy ("true"/"1"), the server wallet refuses to spend: free boots route to
 * PAID (checked pre-consume in executeBoot, so no grant is consumed),
 * post-logging is skipped, and (Batch C decision 6) the server resolver pauses
 * re-sends of already-signed payments. Recording of already-live payments
 * continues (it moves no money). Trips via an env var (needs a redeploy).
 * Paid/client boots are UNAFFECTED — they spend the user's own funds.
 */
export function isServerSpendDisabled(): boolean {
  const v = (process.env.BSV_WALLET_SPEND_DISABLED ?? "").trim().toLowerCase();
  return v === "true" || v === "1";
}

// ── Network timeouts (Phase 2 Build A) ─────────────────────────
// External calls below run INSIDE the wallet mutex, so an unbounded hang would
// wedge every free boot + post-logging site-wide. Read calls abort + fail safe
// (no money moved). A broadcast timeout is INDETERMINATE: the payment stays in
// the ledger (held) and is re-sent unchanged, never rebuilt.
// WhatsOnChain reads use `wocGetText` (woc-fetch.ts): one 10s budget covering
// every retry AND the body read.

const _timing = {
  /** Deadline for the first broadcast of a new payment. */
  broadcastTimeoutMs: 30_000,
  /** In-place re-sends of the SAME tx while ARC answers "held". */
  orphanRetries: 2,
  orphanRetryDelayMs: 1_500,
};

/** Test seam: shrink delays/timeouts so tests don't sleep. */
export function __setWalletTimingForTests(t: Partial<typeof _timing>): void {
  Object.assign(_timing, t);
}

// ── Coins ──────────────────────────────────────────────────

interface UTXO {
  tx_hash: string;
  tx_pos: number;
  value: number;
  sourceTransaction?: Transaction; // own ledger change (0-conf chaining)
}

interface WocUtxo {
  tx_hash: string;
  tx_pos: number;
  value: number;
  height: number;
}

/** Fee buffer reserved on top of the output total when selecting coins. Exported
 *  so the free-boot balance precheck (boot-orchestrator, Build B) uses the SAME
 *  figure the send path needs. */
export const SERVER_FEE_BUFFER_SATS = 500;

/**
 * Thrown ONLY when `strict` is requested and the coin set could not be read.
 *
 * ⚠ The distinction this exists to preserve: an unreadable wallet and an empty
 * wallet are NOT the same fact, and the non-strict path cannot tell them apart
 * (it degrades to the ledger's own change). Spending callers WANT that
 * degradation, since refusing to spend is the safe direction. Reporting callers
 * must not have it: see `/api/health`, which would otherwise raise
 * `wallet_low` — a critical, operator-paging alarm — every time WhatsOnChain
 * hiccups.
 */
export class BalanceUnavailableError extends Error {
  constructor(cause: string) {
    super(`wallet balance unavailable: ${cause}`);
    this.name = "BalanceUnavailableError";
  }
}

async function readWocUnspent(address: string): Promise<WocUtxo[]> {
  const res = await wocGetText(
    `https://api.whatsonchain.com/v1/bsv/main/address/${address}/unspent`,
    "unspent"
  );
  if (!res.ok) throw new BalanceUnavailableError(`WhatsOnChain HTTP ${res.status}`);
  const data = JSON.parse(res.text) as unknown;
  // WoC returns null (not []) for an address with no history at all.
  return Array.isArray(data) ? (data as WocUtxo[]) : [];
}

interface CoinView {
  /** What a new payment may spend right now (see the rules in the file header). */
  spendable: UTXO[];
  /** The raw WhatsOnChain unspent list (any height); null when WoC was not read. */
  woc: WocUtxo[] | null;
}

/**
 * The spendable view. With `neededSats`, own ledger change that already covers
 * it skips the WhatsOnChain read. `strict` throws BalanceUnavailableError when
 * WhatsOnChain cannot be read; otherwise the view degrades to own change.
 */
async function readCoins(
  ledger: ServerLedger,
  address: string,
  neededSats?: number,
  opts?: { strict?: boolean }
): Promise<CoinView> {
  const own: UTXO[] = [];
  for (const c of ledger.spendableChange(address)) {
    try {
      own.push({
        tx_hash: c.txid,
        tx_pos: c.vout,
        value: c.satoshis,
        sourceTransaction: Transaction.fromHex(c.rawTx),
      });
    } catch {
      /* unparseable stored tx — skip; WoC lists the coin once it confirms */
    }
  }
  own.sort((a, b) => b.value - a.value);
  const ownTotal = own.reduce((s, u) => s + u.value, 0);
  if (neededSats !== undefined && own.length > 0 && ownTotal >= neededSats) {
    return { spendable: own, woc: null };
  }

  let woc: WocUtxo[];
  try {
    woc = await readWocUnspent(address);
  } catch (e) {
    if (opts?.strict) {
      throw e instanceof BalanceUnavailableError
        ? e
        : new BalanceUnavailableError(e instanceof Error ? e.message : "read failed");
    }
    return { spendable: own, woc: null };
  }

  // Fresh reservations AFTER the network read (a send may have just landed).
  const reserved = ledger.reservedOutpoints();
  const seen = new Set(own.map((u) => outpointKey(u.tx_hash, u.tx_pos)));
  const allSeen = new Set<string>();
  const usable: UTXO[] = [];
  for (const u of woc) {
    const key = outpointKey(u.tx_hash, u.tx_pos);
    // WoC has returned duplicate outpoints (DECISIONS 2026-06-03) — dedupe.
    if (allSeen.has(key)) continue;
    allSeen.add(key);
    if (!(u.height > 0)) continue; // foreign coins only once confirmed
    if (reserved.has(key) || seen.has(key)) continue;
    seen.add(key);
    usable.push({ tx_hash: u.tx_hash, tx_pos: u.tx_pos, value: u.value });
  }
  const spendable = [...own, ...usable].sort((a, b) => b.value - a.value);
  return { spendable, woc };
}

/**
 * What the wallet HOLDS (health's `balanceSats`, which drives `wallet_low`).
 *
 * WhatsOnChain's unspent list, at any height, keeps listing a CONFIRMED coin
 * after an unconfirmed tx of ours spends it, next to that tx's unconfirmed
 * change — summing it raw counted the same money twice (live, 2026-12-16:
 * ~198.2M reported for a ~99.1M wallet right after a post-log spent the
 * confirmed coin). So:
 *   WoC outpoints NOT spent by one of our own ledger payments (reserved)
 * + the change of our own payments (pending / held / live / confirmed) that is
 *   not itself spent by a later payment and not already listed by WoC.
 * Counting a pending/held payment's change (not its input) means a held tx
 * neither doubles nor empties the figure. Reporting only — never used to
 * select or spend coins. Pure; exported for tests.
 */
export function walletHoldings(
  woc: Array<{ tx_hash: string; tx_pos: number; value: number }>,
  reserved: ReadonlySet<string>,
  ownChange: Array<{ txid: string; vout: number; satoshis: number }>
): number {
  const counted = new Set<string>();
  let total = 0;
  for (const u of woc) {
    const key = outpointKey(u.tx_hash, u.tx_pos);
    if (counted.has(key) || reserved.has(key)) continue; // dedupe; spent by us
    counted.add(key);
    total += u.value;
  }
  for (const c of ownChange) {
    const key = outpointKey(c.txid, c.vout);
    if (c.satoshis <= 0 || counted.has(key) || reserved.has(key)) continue;
    counted.add(key);
    total += c.satoshis;
  }
  return total;
}

/**
 * Spendable balance (what a new payment can use right now). Default
 * (non-strict): an unreadable WhatsOnChain degrades to own change, so a
 * spending caller (the free-boost precheck) refuses instead of failing open.
 * @param opts.strict Throw `BalanceUnavailableError` when the read fails.
 */
export async function getBalance(opts?: { strict?: boolean }): Promise<number> {
  const address = getServerAddress();
  if (!address) return 0;
  const view = await readCoins(getServerLedger(), address, undefined, opts);
  return view.spendable.reduce((s, u) => s + u.value, 0);
}

/**
 * For /api/health: `totalSats` = what the wallet holds (`walletHoldings` — any
 * height, so the critical `wallet_low` alarm does not fire just because the
 * newest tx is held for a minute, and no double count of a coin our own
 * unconfirmed tx spent); `spendableSats` = what a new payment can use now
 * (unchanged). Strict: throws BalanceUnavailableError when WoC can't be read.
 */
export async function getWalletBalances(): Promise<{ totalSats: number; spendableSats: number }> {
  const address = getServerAddress();
  if (!address) return { totalSats: 0, spendableSats: 0 };
  const ledger = getServerLedger();
  const view = await readCoins(ledger, address, undefined, { strict: true });
  const ownChange = ledger
    .all()
    .filter(
      (e) =>
        e.address === address &&
        e.change !== undefined &&
        (e.state === "pending" ||
          e.state === "held" ||
          e.state === "live" ||
          e.state === "confirmed")
    )
    .map((e) => e.change as { txid: string; vout: number; satoshis: number });
  return {
    totalSats: walletHoldings(view.woc ?? [], ledger.reservedOutpoints(), ownChange),
    spendableSats: view.spendable.reduce((s, u) => s + u.value, 0),
  };
}

/** Fetch a confirmed coin's source tx (own change already carries it). */
async function getSourceTransaction(utxo: UTXO): Promise<Transaction | null> {
  if (utxo.sourceTransaction) return utxo.sourceTransaction;
  try {
    const res = await wocGetText(
      `https://api.whatsonchain.com/v1/bsv/main/tx/${utxo.tx_hash}/hex`,
      "tx-hex"
    );
    if (!res.ok) {
      console.error(`OpenCook wallet: WoC /tx/hex returned ${res.status} for ${utxo.tx_hash}`);
      return null;
    }
    const tx = Transaction.fromHex(res.text.trim());
    // Use only the tx we asked for: its id must match the coin's txid.
    if (tx.id("hex") !== utxo.tx_hash) {
      console.error(`OpenCook wallet: WoC /tx/hex returned a different tx for ${utxo.tx_hash}`);
      return null;
    }
    return tx;
  } catch (e) {
    console.error(`OpenCook wallet: getSourceTransaction failed for ${utxo.tx_hash}`, e);
    return null;
  }
}

// ── Send a payment ─────────────────────────────────────────

/** The caller's check-and-write, run INSIDE the ledger-insert transaction. */
export type CommitVerdict = { ok: true } | { ok: false; reason: string; txid?: string };

export interface SendPaymentRequest {
  /** Fixed outputs, including the OP_RETURN with its `ts` (built ONCE by the caller). */
  outputs: Array<{ lockingScript: LockingScript; satoshis: number }>;
  kind: "free_boot" | "post_log";
  postId: number;
  /** free_boot: the booster's address. */
  actor?: string;
  /** Opaque JSON stored with the entry (free_boot: exact payouts to record). */
  meta?: string;
  /**
   * SYNC; runs inside the BEGIN IMMEDIATE transaction that inserts the ledger
   * entry, after the tx is built and signed, before anything is broadcast.
   * Refuse → nothing is written (its own writes roll back), nothing is sent.
   */
  commit?: (txid: string) => CommitVerdict;
  /** Defaults to the app ledger. */
  ledger?: ServerLedger;
}

export type NotSentReason =
  | "insufficient_funds"
  | "source_unavailable"
  | "build_failed"
  | "spend_disabled"
  | "no_wallet"
  | "ledger_write_failed"
  | "commit_refused";

export type SendPaymentResult =
  /** The network has it. The caller records it. */
  | { status: "live"; txid: string }
  /** Signed + in the ledger, not yet accepted (held / indeterminate / timeout,
   *  or following our own earlier payment for the same thing). The ledger owns
   *  it: the resolver re-sends the same bytes and records it once live. */
  | { status: "pending"; txid: string; outcome: string }
  /** Final: can never be accepted, or lost its coin (to a foreign tx, or to an
   *  unrelated own payment). Never re-sent. */
  | { status: "rejected"; txid: string; detail: string }
  /** Nothing was broadcast (and nothing signed was kept). */
  | { status: "not_sent"; reason: NotSentReason; detail?: string; txid?: string };

class CommitRefused extends Error {
  constructor(readonly verdict: { reason: string; txid?: string }) {
    super(`commit refused: ${verdict.reason}`);
  }
}

/**
 * Build, sign, record (ledger, before broadcast), broadcast and classify ONE
 * payment. Never rebuilds after a broadcast. See the file header.
 */
export async function sendPayment(req: SendPaymentRequest): Promise<SendPaymentResult> {
  // Which service each server payment kind uses (broadcaster step 6; unset = ARC).
  applyServerBroadcastConfig();
  // Kill-switch backstop (Build C): no new server spend of any kind.
  if (isServerSpendDisabled()) {
    console.warn("OpenCook wallet: spending DISABLED (BSV_WALLET_SPEND_DISABLED) — not sending");
    return { status: "not_sent", reason: "spend_disabled" };
  }
  const key = getServerKey();
  if (!key) {
    console.error("OpenCook wallet: no BSV_SERVER_WIF configured");
    return { status: "not_sent", reason: "no_wallet" };
  }
  const ledger = req.ledger ?? getServerLedger();
  return withWalletMutex(() => sendInner(key, ledger, req));
}

async function sendInner(
  key: PrivateKey,
  ledger: ServerLedger,
  req: SendPaymentRequest
): Promise<SendPaymentResult> {
  const address = key.toPublicKey().toAddress().toString();
  const needed = req.outputs.reduce((s, o) => s + o.satoshis, 0) + SERVER_FEE_BUFFER_SATS;

  // ── 1. Select coins (largest first). Nothing is reserved until step 3. ──
  const { spendable } = await readCoins(ledger, address, needed);
  const chosen: UTXO[] = [];
  let total = 0;
  for (const u of spendable) {
    chosen.push(u);
    total += u.value;
    if (total >= needed) break;
  }
  if (total < needed) {
    console.error(
      `OpenCook wallet: insufficient spendable funds (${total} < ${needed} sats; unconfirmed foreign coins wait one block)`
    );
    return { status: "not_sent", reason: "insufficient_funds" };
  }

  // ── 2. Build + sign. Nothing has left this process yet. ──
  let tx: Transaction;
  let changeIndex: number | null;
  try {
    tx = new Transaction();
    for (const u of chosen) {
      const sourceTx = await getSourceTransaction(u);
      if (!sourceTx) return { status: "not_sent", reason: "source_unavailable" };
      tx.addInput({
        sourceTransaction: sourceTx,
        sourceOutputIndex: u.tx_pos,
        unlockingScriptTemplate: new P2PKH().unlock(key),
      });
    }
    for (const o of req.outputs) tx.addOutput(o);
    changeIndex = tx.outputs.length;
    tx.addOutput({ lockingScript: new P2PKH().lock(address), change: true });
    // 110 sat/kB: ARC's floor is 100, but tx.fee() sizes the PRE-signing tx while
    // DER signature length varies, so 100 can land 1 sat under → ARC 465.
    await tx.fee(new SatoshisPerKilobyte(110));
    // A 0-sat change output is non-standard — drop it BEFORE signing (removing
    // an output after signing would invalidate SIGHASH_ALL signatures).
    if (!tx.outputs[changeIndex]?.satoshis || (tx.outputs[changeIndex].satoshis ?? 0) <= 0) {
      tx.outputs.splice(changeIndex, 1);
      changeIndex = null;
    }
    await tx.sign();
  } catch (e) {
    console.error("OpenCook: transaction build error (nothing broadcast)", e);
    return {
      status: "not_sent",
      reason: "build_failed",
      detail: e instanceof Error ? e.message : String(e),
    };
  }

  const txid = tx.id("hex") as string;
  // Every stored payment carries Extended Format (DECISIONS broadcaster
  // pre-flip gate 2): the BSV Broadcaster accepts nothing else, and a payment
  // stored without it could only ever be re-sent to legacy ARC. Every input
  // carries its source tx here, so this should never fail; if it does, refuse
  // BEFORE anything is stored or sent (no grant consumed, nothing reserved).
  let ef: string;
  try {
    ef = tx.toHexEF();
  } catch (e) {
    console.error("OpenCook: could not build Extended Format (nothing stored or sent)", e);
    return {
      status: "not_sent",
      reason: "build_failed",
      detail: "no Extended Format",
    };
  }
  const changeSats = changeIndex === null ? 0 : (tx.outputs[changeIndex].satoshis ?? 0);
  const inputs = chosen.map((u) => ({ txid: u.tx_hash, vout: u.tx_pos }));

  // ── 3. ONE IMMEDIATE transaction: re-check reservations, run the caller's
  //       commit (grant consume / "still needed" checks), insert the entry.
  //       If it throws or refuses, NOTHING is broadcast. ──
  try {
    ledger.tx(() => {
      const reserved = ledger.core.reservedOutpoints();
      if (inputs.some((i) => reserved.has(outpointKey(i.txid, i.vout)))) {
        // Another process (or a race) reserved one of our coins first.
        throw new CommitRefused({ reason: "coin_reserved" });
      }
      if (req.commit) {
        const v = req.commit(txid);
        if (!v.ok) throw new CommitRefused(v);
      }
      ledger.core.add({
        txid,
        rawTx: tx.toHex(),
        ef,
        address,
        inputs,
        change:
          changeIndex !== null && changeSats > 0
            ? { txid, vout: changeIndex, satoshis: changeSats }
            : undefined,
        postId: req.postId,
        kind: req.kind,
        actor: req.actor,
        meta: req.meta,
        spendSats: total - changeSats,
        state: "pending",
      });
    });
  } catch (e) {
    if (e instanceof CommitRefused) {
      if (e.verdict.reason === "coin_reserved") {
        return { status: "not_sent", reason: "ledger_write_failed", detail: "coin_reserved" };
      }
      return {
        status: "not_sent",
        reason: "commit_refused",
        detail: e.verdict.reason,
        txid: e.verdict.txid,
      };
    }
    console.error("OpenCook wallet: could not record payment — NOT broadcasting", e);
    return { status: "not_sent", reason: "ledger_write_failed", detail: String(e) };
  }

  // ── 4. Broadcast (re-sending the SAME tx in place while ARC holds it). ──
  let inPlaceResends = 0; // observability only (arc-status-stats)
  const classified = await sendWithOrphanResend(tx, "OpenCook wallet", {
    kind: req.kind,
    retries: _timing.orphanRetries,
    delayMs: _timing.orphanRetryDelayMs,
    timeoutMs: _timing.broadcastTimeoutMs,
    onNonAnswer: (id) => {
      try {
        ledger.update(id, { hadNonAnswer: true });
      } catch (err) {
        console.error("OpenCook wallet: could not flag non-answer", err);
      }
    },
    onRetry: () => {
      inPlaceResends++;
    },
  });
  // LOG-ONLY (F1 evidence): ARC's txStatus on a success. Every earlier send in
  // the loop above was `held` (never a success), so this final answer is the
  // only success it can see. Never throws; changes nothing below.
  if ((classified.provider ?? activeProvider(req.kind).name) !== "broadcaster") {
    recordArcClassified("server_send", classified, inPlaceResends > 0 ? "inplace_resend" : "first");
  }
  // Step 8, shadow mode (OFF unless BSV_BROADCASTER_SHADOW): after ARC accepted
  // it, hand the SAME tx to the Broadcaster in the background, log only.
  // Never awaited, never throws.
  if (classified.provider === "arc") shadowAfterArcSuccess(tx, req.kind, classified.outcome);

  // ── 5. Apply the shared outcome rules. ──
  let applied: ReturnType<ServerLedger["apply"]>;
  try {
    const entry = ledger.get(txid);
    if (!entry) throw new Error("ledger entry vanished");
    applied = ledger.apply(entry, classified);
  } catch (e) {
    // The entry stays `pending` (sent, answer not applied): the resolver re-sends
    // the same bytes and applies that answer. Never rebuilt.
    console.error(`OpenCook wallet: could not apply outcome for ${txid} — left pending`, e);
    return { status: "pending", txid, outcome: classified.outcome };
  }

  switch (applied.kind) {
    case "live":
      return { status: "live", txid };
    case "pending": {
      if (applied.txid === txid) {
        console.warn(
          `OpenCook wallet: ${txid} not yet accepted (${classified.outcome} ${classified.code}) — held in the send ledger, will re-send the same tx`
        );
        return { status: "pending", txid, outcome: classified.outcome };
      }
      // A conflict whose winner is one of OUR payments. Same payment (same
      // kind/post/actor) → follow it; an unrelated payment won the coin → this
      // one is dead (never rebuilt; the caller may start a NEW payment).
      const winner = ledger.get(applied.txid);
      if (winner && sameIntent(winner, req)) {
        return { status: "pending", txid: applied.txid, outcome: "followed" };
      }
      return { status: "rejected", txid, detail: `coin spent by own tx ${applied.txid}` };
    }
    case "rejected":
      console.error(`OpenCook: broadcast REJECTED txid=${txid}: ${applied.detail}`);
      return { status: "rejected", txid, detail: applied.detail };
    case "conflict_foreign":
      console.error(`OpenCook: inputs of ${txid} spent by a foreign tx: ${applied.detail}`);
      return { status: "rejected", txid, detail: `conflict: ${applied.detail}` };
  }
}

function sameIntent(e: SendEntry, req: SendPaymentRequest): boolean {
  return (
    e.kind === req.kind && e.postId === req.postId && (e.actor ?? null) === (req.actor ?? null)
  );
}

/** Test seam: reset the cached key and the mutex. */
export function __resetWalletForTests(): void {
  _serverKey = null;
  _mutex.chain = Promise.resolve();
}
