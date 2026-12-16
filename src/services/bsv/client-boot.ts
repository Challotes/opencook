/**
 * Client-side trustless boot transaction builder for OpenCook.
 *
 * Runs entirely in the BROWSER. The user's browser builds a multi-output
 * split transaction, signs it with their private key, and broadcasts
 * directly to the BSV network via ARC. Zero server custody.
 *
 * Flow:
 * 1. Receive contributor shares (fetched by caller from /api/boot-shares)
 * 2. Fetch user's UTXOs from WhatsOnChain (minus send-ledger reservations)
 * 3. Fetch source transaction hex for each UTXO from WhatsOnChain
 * 4. Build multi-output tx: one P2PKH per contributor + OP_RETURN metadata + change
 * 5. Sign with user's private key; sign the boot-confirm message for its txid
 * 6. Write the payment to the SEND LEDGER (before broadcast — it now owns its coins)
 * 7. Broadcast via ARC and classify the result (lib/broadcast-outcome.ts)
 * 8. Return success / pending / failure — NEVER rebuild a signed payment
 *
 * Double-spend prevention (DECISIONS.md "Send ledger: a signed payment owns its
 * coins; never rebuild, resend the same tx"):
 * - Promise-based mutex — only one payment builds/broadcasts at a time
 * - Send ledger — every signed payment is recorded BEFORE broadcast; its inputs
 *   are reserved (across reloads/tabs) until it resolves; held/indeterminate
 *   payments are re-sent byte-identically by `resolvePendingSends()`, never rebuilt
 * - 0-conf chaining — only the change of NETWORK-ACCEPTED payments (ledger
 *   `spendableChange`) is chained on; never the change of a held tx
 * - Spent-set — legacy secondary filter for stale WoC data
 */

import { bootAuditPayload } from "@/lib/boot-audit";
import { bootConfirmMessage } from "@/lib/boot-message";
import {
  type ClassifiedBroadcast,
  classifyBroadcast,
  isReleasableRejection,
} from "@/lib/broadcast-outcome";
import { broadcastTx } from "./broadcast";
import {
  type BootConfirmBody,
  getSendLedger,
  isUnresolved,
  outpointKey,
  type SendEntry,
  type SendKind,
} from "./send-ledger";

// ── Types ───────────────────────────────────────────────────

export interface BootShare {
  address: string;
  sats: number;
  type: string; // 'pool_share' | 'boost_bonus' | 'platform'
}

export interface ClientBootResult {
  /**
   * `pending` = the payment is SIGNED and owned by the send ledger, but the
   * network hasn't accepted it yet (orphan-held / unknown). It is NOT a failure
   * and must NOT be retried by rebuilding — `resolvePendingSends()` re-sends the
   * same bytes and records it once live. `txid` names the ledger payment.
   */
  status:
    | "success"
    | "pending"
    | "insufficient_funds"
    | "needs_consolidation"
    | "broadcast_failed"
    | "error";
  txid?: string;
  rawTx?: string;
  error?: string;
  balance?: number;
  /** On `insufficient_funds`: the network fee a boot tx needs ON TOP of the
   * boot price. The deposit/top-up surface adds this to the price so "you have
   * enough" can't disagree with the builder. Purely a report of the fee the
   * selector already computed — does not affect selection, signing, or broadcast. */
  estimatedFee?: number;
}

interface WocUtxo {
  tx_hash: string;
  tx_pos: number;
  value: number;
  /** Block height — 0 for unconfirmed mempool UTXOs, > 0 for confirmed */
  height: number;
}

/** Extended UTXO with optional sourceTransaction for 0-conf chaining.
 * Pending change entries leave `height` undefined since they're not yet indexed. */
interface ClientUtxo extends Omit<WocUtxo, "height"> {
  height?: number;
  sourceTransaction?: import("@bsv/sdk").Transaction;
}

// ── SDK loader (same pattern as identity.ts) ────────────────

let _bsvSdkPromise: Promise<typeof import("@bsv/sdk")> | null = null;

function getBsvSdk(): Promise<typeof import("@bsv/sdk")> {
  if (!_bsvSdkPromise) {
    _bsvSdkPromise = import("@bsv/sdk");
  }
  return _bsvSdkPromise;
}

// ── Timing (test seam) ──────────────────────────────────────

const _timing = {
  /** Delay between the short in-place orphan re-sends of the SAME tx. */
  orphanRetryDelayMs: 1500,
  /** In-place orphan re-sends before handing the payment to the resolver. */
  orphanRetries: 3,
};

/** Test seam: shrink delays so scenario tests don't sleep. */
export function __setClientBootTimingForTests(t: Partial<typeof _timing>): void {
  Object.assign(_timing, t);
}

// ── Transaction Mutex ──────────────────────────────────────
// Only one payment builds/broadcasts at a time (boots, consolidation, and the
// pending-send resolver all share it). Same promise-chain pattern as the
// server wallet mutex.

let _txMutexChain: Promise<void> = Promise.resolve();

function acquireTxMutex(): Promise<() => void> {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ticket = _txMutexChain.then(() => {});
  _txMutexChain = _txMutexChain.then(() => gate);
  return ticket.then(() => release);
}

// ── Spent tracking ─────────────────────────────────────────

/** UTXOs consumed by NETWORK-ACCEPTED txs — secondary blacklist for stale WoC
 *  data. Persisted to localStorage. The send ledger is the primary guard. */
const SPENT_STORAGE_KEY = "opencook_spent_utxos";

function loadSpentSet(): Set<string> {
  try {
    const stored = localStorage.getItem(SPENT_STORAGE_KEY);
    return stored ? new Set(JSON.parse(stored) as string[]) : new Set();
  } catch {
    return new Set();
  }
}

function saveSpentSet(spent: Set<string>): void {
  try {
    // Keep only the most recent entries to avoid unbounded growth
    const arr = Array.from(spent);
    const trimmed = arr.length > 500 ? arr.slice(-500) : arr;
    localStorage.setItem(SPENT_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    /* localStorage unavailable — silent fail */
  }
}

const _spent = loadSpentSet();

function utxoKey(txHash: string, txPos: number): string {
  return outpointKey(txHash, txPos);
}

// ── WhatsOnChain helpers ────────────────────────────────────

/** Ledger change of network-accepted payments, ready to chain on at 0-conf. */
async function ledgerChangeUtxos(address: string): Promise<ClientUtxo[]> {
  const { Transaction } = await getBsvSdk();
  const out: ClientUtxo[] = [];
  for (const c of getSendLedger().spendableChange(address)) {
    if (_spent.has(utxoKey(c.txid, c.vout))) continue;
    try {
      out.push({
        tx_hash: c.txid,
        tx_pos: c.vout,
        value: c.satoshis,
        sourceTransaction: Transaction.fromHex(c.rawTx),
      });
    } catch {
      /* unparseable stored tx — skip; WoC will list it once indexed */
    }
  }
  return out;
}

async function fetchUtxos(address: string, neededSats?: number): Promise<ClientUtxo[]> {
  // 0-conf chain from the LEDGER (survives reloads; never held change).
  const chain = await ledgerChangeUtxos(address);

  // If ledger change covers our needs, skip the WoC fetch entirely
  if (neededSats !== undefined && chain.length > 0) {
    const chainTotal = chain.reduce((sum, u) => sum + u.value, 0);
    if (chainTotal >= neededSats) {
      return chain;
    }
  }

  const res = await fetch(`/api/unspent?address=${address}&fresh=1`);
  if (!res.ok) {
    throw new Error(`UTXO fetch failed: ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  // WoC returns null (not []) for addresses with no history at all
  if (!Array.isArray(data)) {
    return chain;
  }

  const wocUtxos = data as WocUtxo[];

  // Read reservations FRESH (another tab may have signed a payment).
  const reserved = getSendLedger().reservedOutpoints();

  // Deduplicate: ledger change takes priority (it has sourceTransaction).
  // Filter out anything a signed payment owns (ledger) or a live tx spent (_spent).
  // No height filtering — at 100 sat/kb (GorillaPool's minimum), all txs confirm
  // in the next block. Filtering unconfirmed UTXOs actively harms UX by hiding
  // valid recently-received funds.
  const chainKeys = new Set(chain.map((u) => utxoKey(u.tx_hash, u.tx_pos)));
  const filtered = wocUtxos.filter((u) => {
    const key = utxoKey(u.tx_hash, u.tx_pos);
    return !chainKeys.has(key) && !_spent.has(key) && !reserved.has(key);
  });

  // Clean up the legacy spent set: if WoC no longer returns a spent UTXO it is
  // mined-spent. NEVER drop a key the ledger still reserves — WoC lagged ~9 min
  // behind a live tx on 2026-12-15, and dropping the guard re-exposed a coin a
  // signed payment owned.
  const wocKeys = new Set(wocUtxos.map((u) => utxoKey(u.tx_hash, u.tx_pos)));
  let spentChanged = false;
  for (const spentKey of _spent) {
    if (!wocKeys.has(spentKey) && !reserved.has(spentKey)) {
      _spent.delete(spentKey);
      spentChanged = true;
    }
  }
  if (spentChanged) saveSpentSet(_spent);

  // Merge ledger change + filtered WoC, sort largest first
  const all: ClientUtxo[] = [...chain, ...filtered];
  all.sort((a, b) => b.value - a.value);
  return all;
}

async function fetchSourceTxHex(txHash: string): Promise<string> {
  // Proxy through our server to avoid CORS on WoC /tx/hex endpoint
  const res = await fetch(`/api/tx-hex?txid=${txHash}`);
  if (!res.ok) {
    throw new Error(`Source tx fetch failed for ${txHash}: ${res.status}`);
  }
  return res.text();
}

// ── Validation ──────────────────────────────────────────────

function validateShares(shares: BootShare[], bootPriceSats: number): string | null {
  if (shares.length === 0) {
    return "No shares provided";
  }

  const totalDistributed = shares.reduce((sum, s) => sum + s.sats, 0);

  if (totalDistributed !== bootPriceSats) {
    return `Share total ${totalDistributed} does not match boot price ${bootPriceSats}`;
  }

  for (const share of shares) {
    if (share.sats <= 0) {
      return `Invalid sats value ${share.sats} for address ${share.address}`;
    }
    if (!share.address || share.address.length < 25) {
      return `Invalid address: ${share.address}`;
    }
  }

  return null;
}

// ── UTXO selection ──────────────────────────────────────────

/**
 * Maximum inputs per boot transaction.
 *
 * Each P2PKH input is ~148 bytes. At 0.1 sat/byte (100 sat/kb):
 *   20 inputs  = ~2,960 bytes = ~296 sats fee — easily covered by boot price
 *   50 inputs  = ~7,400 bytes = ~740 sats fee — within boot price floor
 *
 * Capping at 20 keeps the fee well under 1,500 sats on any realistic BSV fee rate.
 * Users with >20 UTXOs consolidate at a rate of ~20 per boot (change output merges them).
 * A user with 290 UTXOs is fully consolidated after ~15 boots.
 */
const MAX_CONSOLIDATION_INPUTS = 20;

/**
 * Estimate the fee for a transaction with N inputs and M outputs (P2PKH).
 * Byte formula: 10 (overhead) + 148 * inputs + 34 * outputs + 280 (OP_RETURN est.)
 * The OP_RETURN carries a JSON boot-audit record. Adding the `post_cid` field
 * (a 64-hex string) grew that payload ~157 → ~232 bytes, so the reserve was
 * raised 200 → 280 to keep input-selection margin. NOTE: this estimate only
 * sizes UTXO selection — the actual fee is the SDK's exact `tx.fee()` on the
 * built tx, so the payload size can't underpay (this reserve only prevents a
 * spurious insufficient_funds at a balance edge; it is NOT a security change).
 * If a future field is added to the boot-audit record (see lib/boot-audit.ts)
 * and the payload grows further, RAISE this 280 constant to keep the margin.
 * Rate: 0.1 sat/byte (100 sat/kb) to match ARC's minimum policy.
 */
function estimateFee(inputCount: number, outputCount: number): number {
  const bytes = 10 + 148 * inputCount + 34 * outputCount + 280;
  return Math.max(100, Math.ceil(bytes * 0.1));
}

/**
 * Exclude 1-satoshi outputs from a working UTXO set.
 *
 * A 1-sat output is the canonical carrier for a 1Sat Ordinal / BSV-21 token.
 * If such a token mis-lands on the user's identity/payment address, spending it
 * as a fee/payment input would irreversibly BURN it. This floor guarantees a
 * 1-sat output can NEVER be selected as an input.
 *
 * Threshold is exactly `value > 1` (only 1-sat outputs are excluded): 2–15 sat
 * coins are legitimate spendable change and MUST stay usable. (Consolidation
 * separately refuses anything below DUST_THRESHOLD = 16, so it is already safe;
 * this keeps the *selection* path consistent — neither path spends a 1-sat coin.)
 *
 * Applied at BOTH the point the working set is first obtained (so `balance` and
 * the `needs_consolidation` decision agree with what is actually selectable) AND
 * inside `selectUtxos` itself (defense-in-depth: the selector is safe regardless
 * of caller). Pure + no network — safe to unit test in isolation.
 */
export function excludeOrdinalDust(utxos: ClientUtxo[]): ClientUtxo[] {
  return utxos.filter((u) => u.value > 1);
}

/**
 * Select UTXOs to cover the target amount, opportunistically consolidating extras.
 *
 * Strategy:
 * 1. Sort UTXOs smallest-first so tiny ones get swept up first.
 * 2. Fill up to MAX_CONSOLIDATION_INPUTS, re-calculating the fee budget each time.
 * 3. Stop early if we have enough value AND adding another input costs more in fee
 *    than the UTXO is worth (dust threshold).
 *
 * Effect: users with many tiny UTXOs consolidate ~20 per boot for free.
 * Users with a single large UTXO select just that one (unchanged behaviour).
 *
 * Exported for unit testing.
 */
export function selectUtxos(
  utxos: ClientUtxo[],
  bootPriceSats: number,
  outputCount: number
): { selected: ClientUtxo[]; total: number; estimatedFee: number } | null {
  // Never let a 1-sat ordinal/token output enter the candidate set (defense-in-depth;
  // the caller also pre-filters at fetch time so balance/needs_consolidation agree).
  const candidates = excludeOrdinalDust(utxos);
  if (candidates.length === 0) return null;

  // Separate large UTXOs (can cover boot alone) from tiny ones
  // Smallest-first so tiny UTXOs get consumed on each boot
  const sorted = [...candidates].sort((a, b) => a.value - b.value);

  const selected: ClientUtxo[] = [];
  let total = 0;

  for (const utxo of sorted) {
    if (selected.length >= MAX_CONSOLIDATION_INPUTS) break;

    selected.push(utxo);
    total += utxo.value;

    const fee = estimateFee(selected.length, outputCount);
    const needed = bootPriceSats + fee;

    // We have enough. Check if the next UTXO is worth including.
    // Include it only if it's worth more than the marginal fee cost of one extra input.
    if (total >= needed) {
      const nextUtxo = sorted[selected.length]; // next candidate (not yet selected)
      if (!nextUtxo) break; // no more UTXOs
      const marginalFee = estimateFee(selected.length + 1, outputCount) - fee;
      if (nextUtxo.value <= marginalFee) break; // dust — stop here
      // Otherwise keep going to consolidate it
    }
  }

  const fee = estimateFee(selected.length, outputCount);
  if (total >= bootPriceSats + fee) {
    return { selected, total, estimatedFee: fee };
  }

  return null; // Insufficient funds
}

// ── Send ledger helpers ─────────────────────────────────────

type BsvTx = import("@bsv/sdk").Transaction;

/** Broadcast, never throwing: a thrown network error is an `indeterminate` outcome. */
async function sendOnce(tx: BsvTx): Promise<ClassifiedBroadcast> {
  try {
    return classifyBroadcast(await broadcastTx(tx));
  } catch (e) {
    return classifyBroadcast(e instanceof Error ? e : new Error(String(e)));
  }
}

/** Flag a ledger entry as having had a non-answer (see SendEntry.hadNonAnswer). */
function markNonAnswer(txid: string): void {
  const ledger = getSendLedger();
  const e = ledger.get(txid);
  if (e && !e.hadNonAnswer) ledger.update(txid, { hadNonAnswer: true });
}

/**
 * Broadcast a signed tx; while ARC holds it as an orphan, re-send the SAME tx a
 * few times in place (cheap, idempotent). Whatever the outcome after that, the
 * caller follows the ledger rules — never a rebuild.
 */
async function sendWithOrphanResend(
  tx: BsvTx,
  label: string,
  onRetry?: () => void
): Promise<ClassifiedBroadcast> {
  let c = await sendOnce(tx);
  for (let i = 0; i < _timing.orphanRetries && c.outcome === "held"; i++) {
    // This send got a non-answer: remember it before re-sending, so a later
    // time/policy-dependent rejection cannot release the inputs (H2).
    markNonAnswer(tx.id("hex") as string);
    console.log(
      `[${label}] Parent in orphan mempool — re-sending same tx ${i + 1}/${_timing.orphanRetries}`
    );
    onRetry?.();
    await new Promise((r) => setTimeout(r, _timing.orphanRetryDelayMs));
    c = await sendOnce(tx);
  }
  return c;
}

/**
 * Did the network give a REAL answer about this tx? Anything but indeterminate
 * is one. Of the indeterminate answers, ONLY the tx-specific ARC codes 460/462
 * count (ARC answered about the tx itself, e.g. forever for a tx whose parent
 * vanished, and the 24h bound must still be able to free it). Generic 4xx
 * (400/401/403/404/409/413/425 — auth, routing, policy, proxy) say nothing
 * about the tx: an ARC outage or moved endpoint answering 401/404 to everything
 * must NOT release a payment that may be live (that would unblock its post and
 * let a retry pay twice). Offline / timeouts / 5xx (the SDK reports a thrown
 * fetch as code "500") are not answers either (M1).
 */
function networkAnswered(c: ClassifiedBroadcast): boolean {
  if (c.outcome !== "indeterminate") return true;
  const code = c.code.trim();
  return code === "460" || code === "462";
}

type AppliedOutcome =
  | { kind: "live" }
  | { kind: "pending"; txid: string }
  | { kind: "rejected"; detail: string }
  | { kind: "conflict_foreign"; detail: string };

/**
 * Apply a classified broadcast to a ledger entry. The ONLY place a payment's
 * state changes on a broadcast answer (boots, consolidation, resolver).
 */
function applyOutcome(entry: SendEntry, c: ClassifiedBroadcast): AppliedOutcome {
  const ledger = getSendLedger();
  const now = Date.now();
  switch (c.outcome) {
    case "live":
    case "already_known": {
      // Consolidation has nothing to record → straight to confirmed.
      ledger.setState(entry.txid, entry.kind === "boot" ? "live" : "confirmed", {
        lastSentAt: now,
      });
      // Our OTHER unresolved payments spending any of the same coins can never
      // confirm now (held-vs-held siblings: the first to go live wins). Their
      // inputs shared with this one stay reserved via this live entry.
      for (const o of ledger.sharingInputs(entry.txid, entry.inputs)) {
        if (o.state === "pending" || o.state === "held") {
          ledger.setState(o.txid, "rejected", {
            lastSentAt: now,
            note: `conflict: lost to own tx ${entry.txid}`,
          });
        }
      }
      for (const i of entry.inputs) _spent.add(utxoKey(i.txid, i.vout));
      while (_spent.size > 500) {
        const first = _spent.values().next().value;
        if (first) _spent.delete(first);
      }
      saveSpentSet(_spent);
      return { kind: "live" };
    }
    case "held":
    case "indeterminate":
      ledger.setState(entry.txid, "held", {
        lastSentAt: now,
        hadNonAnswer: true,
        note: `${c.outcome}: ${c.code} ${c.description}`.trim().slice(0, 200),
      });
      return { kind: "pending", txid: entry.txid };
    case "rejected": {
      // H2: a time/policy-dependent rejection after an earlier non-answer is NOT
      // proof the payment is dead (the same bytes may already be live). Keep it
      // held — inputs reserved, post blocked — until it resolves or the 24h bound.
      const hadNonAnswer = (ledger.get(entry.txid) ?? entry).hadNonAnswer === true;
      if (!isReleasableRejection(c, hadNonAnswer)) {
        ledger.setState(entry.txid, "held", {
          lastSentAt: now,
          hadNonAnswer: true,
          note: `rejected after a non-answer (kept held): ${c.code} ${c.description}`
            .trim()
            .slice(0, 200),
        });
        return { kind: "pending", txid: entry.txid };
      }
      ledger.setState(entry.txid, "rejected", {
        lastSentAt: now,
        note: `rejected: ${c.code} ${c.description}`.trim().slice(0, 200),
      });
      return { kind: "rejected", detail: `${c.code} ${c.description}`.trim() };
    }
    case "conflict": {
      const ours = ledger.findAny(c.competingTxs).filter((e) => e.txid !== entry.txid);
      if (ours.length > 0) {
        // The competitor IS one of our own signed payments — follow it. It is in
        // the mempool, so it is live: re-reserve its inputs and let the resolver
        // record it. This entry is the dead duplicate. NEVER rebuild.
        ledger.setState(entry.txid, "rejected", {
          lastSentAt: now,
          note: `conflict: lost to own tx ${ours[0].txid}`,
        });
        for (const o of ours) {
          if (o.state !== "live" && o.state !== "confirmed") {
            ledger.setState(o.txid, o.kind === "boot" ? "live" : "confirmed", {
              lastSentAt: now,
              note: "revived: seen as a competing tx in the mempool",
            });
          }
        }
        return { kind: "pending", txid: ours[0].txid };
      }
      // ARC conflict bodies (466 / "conflict") often carry NO competingTxs. If
      // another of OUR payments spends any of the same coins, that payment is
      // the competitor (two tabs, or a resend raced a rebuild) — never rebuild.
      const siblings = ledger.sharingInputs(entry.txid, entry.inputs);
      if (siblings.length > 0) {
        const winner = siblings.find((o) => o.state === "live" || o.state === "confirmed");
        if (winner) {
          // A sibling is network-accepted → it won; this entry is the dead duplicate.
          ledger.setState(entry.txid, "rejected", {
            lastSentAt: now,
            note: `conflict: shares inputs with own tx ${winner.txid}`,
          });
          return { kind: "pending", txid: winner.txid };
        }
        // Only pending/held siblings: ARC may call BOTH sides DOUBLE_SPEND until
        // one mines, so THIS entry may be the winner. Stay held (inputs reserved,
        // post blocked); the resolver re-sends both, the first to classify
        // live/already_known wins and rejects the rest (live case above). Two
        // siblings that never go live are both released by the 24h bound.
        ledger.setState(entry.txid, "held", {
          lastSentAt: now,
          hadNonAnswer: true,
          note: `conflict: shares inputs with own unresolved tx ${siblings[0].txid}`,
        });
        return { kind: "pending", txid: entry.txid };
      }
      // Spent by a tx we don't know (another device / wallet). The coin is gone:
      // keep it out of selection, do NOT rebuild automatically, and keep the
      // post blocked from "tap to retry" for FOREIGN_CONFLICT_COOLDOWN_MS
      // (SendLedger.isPostBlocked).
      ledger.setState(entry.txid, "rejected", {
        lastSentAt: now,
        keepInputsReserved: true,
        note: `conflict: inputs spent elsewhere ${c.competingTxs.join(",")}`.slice(0, 300),
      });
      return { kind: "conflict_foreign", detail: `${c.code} ${c.description}`.trim() };
    }
  }
}

/** Sign the boot-confirm message for this txid (booter auth, SECURITY_AUDIT Step 7). */
function buildBootConfirmBody(
  privateKey: import("@bsv/sdk").PrivateKey,
  postId: number,
  txid: string,
  rawTx: string,
  booterName: string
): BootConfirmBody {
  const message = bootConfirmMessage(postId, txid);
  const signature = privateKey
    .sign(Array.from(new TextEncoder().encode(message)))
    .toDER("hex") as string;
  return {
    postId,
    txid,
    rawTx,
    booterPubkey: privateKey.toPublicKey().toString(),
    signature,
    booterName,
  };
}

/** Record a signed payment in the ledger BEFORE broadcast. Returns null if it can't be persisted. */
function recordBeforeBroadcast(args: {
  tx: BsvTx;
  address: string;
  kind: SendKind;
  inputs: Array<{ tx_hash: string; tx_pos: number }>;
  changeIndex: number | null;
  postId?: number;
  confirm?: BootConfirmBody;
}): SendEntry | null {
  const { tx, address, kind, inputs, changeIndex, postId, confirm } = args;
  const txid = tx.id("hex") as string;
  let ef: string | undefined;
  try {
    ef = tx.toHexEF();
  } catch {
    ef = undefined; // every input has a sourceTransaction here, so this shouldn't happen
  }
  const changeSats = changeIndex === null ? 0 : (tx.outputs[changeIndex]?.satoshis ?? 0);
  try {
    return getSendLedger().add({
      txid,
      rawTx: tx.toHex(),
      ef,
      address,
      inputs: inputs.map((u) => ({ txid: u.tx_hash, vout: u.tx_pos })),
      change:
        changeIndex !== null && changeSats > 0
          ? { txid, vout: changeIndex, satoshis: changeSats }
          : undefined,
      postId,
      kind,
      confirm,
    });
  } catch (e) {
    console.error("[send-ledger] could not record payment — NOT broadcasting:", e);
    return null;
  }
}

/**
 * Is there a signed boost for this post that hasn't resolved yet, or one that
 * recently lost a conflict to an unknown tx? (blocks "tap to retry")
 */
export function hasUnresolvedSendForPost(postId: number): boolean {
  try {
    return getSendLedger().isPostBlocked(postId);
  } catch {
    return false;
  }
}

/** Any signed payment still pending / held / awaiting record? (drives the resolver poll) */
export function hasUnresolvedSends(): boolean {
  try {
    return getSendLedger().unresolved().length > 0;
  } catch {
    return false;
  }
}

// ── Main entry point ────────────────────────────────────────

/**
 * Build, sign, record, and broadcast a boot transaction entirely in the browser.
 *
 * Uses a mutex to serialize calls — rapid clicks queue up instead of racing for
 * the same UTXOs. Unresolved earlier payments are re-sent first (same bytes).
 *
 * @param wif        - User's private key in WIF format
 * @param userAddress - User's BSV address (for change output)
 * @param postId     - The post being booted
 * @param shares     - Contributor payout shares (must sum to bootPriceSats)
 * @param bootPriceSats - Total boot price in satoshis
 * @param onStatus   - Optional callback for status updates ("sending" | "retrying")
 * @param postCid    - Chain-reproducible id of the boosted post (see
 *   lib/content-id.ts); echoed into the boot audit record as post_cid.
 * @param booterName - Display name stored in the pre-signed boot-confirm body.
 */
export async function clientSideBoot(
  wif: string,
  userAddress: string,
  postId: number,
  shares: BootShare[],
  bootPriceSats: number,
  onStatus?: (status: "sending" | "retrying") => void,
  postCid?: string,
  booterName?: string
): Promise<ClientBootResult> {
  // ── Validate inputs ─────────────────────────────────────
  const validationError = validateShares(shares, bootPriceSats);
  if (validationError) {
    return { status: "error", error: validationError };
  }

  // ── Acquire mutex — only one tx builds at a time ────────
  const release = await acquireTxMutex();

  try {
    // Re-send earlier unresolved payments FIRST (same bytes). Their outcome can
    // free coins (rejected), make change spendable (live), or keep them reserved.
    try {
      await _resolveInner();
    } catch (e) {
      console.warn("[clientSideBoot] pending-send resolve failed (continuing):", e);
    }
    // Never build a second payment for a post that already has one in flight
    // (or that just lost a conflict to an unknown tx — cooldown).
    const blocking = getSendLedger().blockingEntryForPost(postId);
    if (blocking) {
      return { status: "pending", txid: blocking.txid };
    }
    return await _clientSideBootInner(
      wif,
      userAddress,
      postId,
      shares,
      bootPriceSats,
      onStatus,
      postCid,
      booterName ?? userAddress
    );
  } finally {
    release();
  }
}

/**
 * Internal implementation — caller must hold the mutex.
 */
async function _clientSideBootInner(
  wif: string,
  userAddress: string,
  postId: number,
  shares: BootShare[],
  bootPriceSats: number,
  onStatus: ((status: "sending" | "retrying") => void) | undefined,
  postCid: string | undefined,
  booterName: string
): Promise<ClientBootResult> {
  try {
    const { Transaction, PrivateKey, P2PKH, Script, OP, SatoshisPerKilobyte } = await getBsvSdk();

    // ── Parse private key ───────────────────────────────────
    let privateKey: InstanceType<typeof PrivateKey>;
    try {
      privateKey = PrivateKey.fromWif(wif);
    } catch {
      return { status: "error", error: "Invalid private key" };
    }

    onStatus?.("sending");

    // ── Fetch UTXOs (ledger reservations + spent filtering + ledger change) ─
    // Use a conservative worst-case estimate for the ledger-change shortcut check:
    // MAX_CONSOLIDATION_INPUTS inputs, shares.length + 2 outputs (payouts + OP_RETURN + change)
    const outputCount = shares.length + 2; // contributor outputs + OP_RETURN + change
    const worstCaseFee = estimateFee(MAX_CONSOLIDATION_INPUTS, outputCount);
    const totalNeeded = bootPriceSats + worstCaseFee;

    // Exclude 1-sat ordinal/token outputs ONCE, at the point the working set is
    // first obtained, so `balance` (below), the `needs_consolidation` decision, and
    // `selectUtxos` all operate on the SAME spendable set — they can't disagree by a
    // few sats. A wallet whose ONLY coins are 1-sat now correctly reports 0 spendable
    // → insufficient_funds (it can't fund a boot without burning the token anyway).
    const utxos = excludeOrdinalDust(await fetchUtxos(userAddress, totalNeeded));

    if (utxos.length === 0) {
      console.warn(
        "[clientSideBoot] No UTXOs found for address:",
        userAddress,
        "— address may have no confirmed/unconfirmed outputs"
      );
      return {
        status: "insufficient_funds",
        balance: 0,
        estimatedFee: estimateFee(1, outputCount),
      };
    }

    const balance = utxos.reduce((sum, u) => sum + u.value, 0);

    // ── Select UTXOs (with opportunistic consolidation) ─────
    // Grabs up to MAX_CONSOLIDATION_INPUTS tiny UTXOs on every boot.
    // Users with fragmented wallets consolidate ~20 UTXOs per boot for free.
    const selection = selectUtxos(utxos, bootPriceSats, outputCount);
    if (!selection) {
      // Check if total balance COULD cover boot after consolidation
      // (wallet is too fragmented, not actually broke)
      const minBootFee = estimateFee(1, outputCount); // 1 consolidated input
      if (balance >= bootPriceSats + minBootFee) {
        console.log(
          `[clientSideBoot] Wallet fragmented: balance=${balance} sats across ${utxos.length} UTXOs — needs consolidation`
        );
        return { status: "needs_consolidation", balance };
      }
      console.warn(
        `[clientSideBoot] Insufficient funds: balance=${balance} sats, needed=${bootPriceSats + worstCaseFee} sats, address=${userAddress}`
      );
      // minBootFee is the threshold this branch tests against (balance <
      // bootPriceSats + minBootFee), so reporting it makes the top-up shortfall
      // exact and always positive here.
      return { status: "insufficient_funds", balance, estimatedFee: minBootFee };
    }
    // ── Fetch source transactions (batched to avoid WoC rate limits) ──
    // For 0-conf chained UTXOs, sourceTransaction is already attached — skip the fetch.
    // Batch in groups of 5 with 1s delay to stay under WoC's ~3 req/s limit.
    // The server-side tx-hex proxy caches results, so repeated txids are instant.
    const SOURCE_BATCH = 5;
    const sourceTxs: Array<{ utxo: ClientUtxo; sourceTx: InstanceType<typeof Transaction> }> = [];
    try {
      for (let i = 0; i < selection.selected.length; i += SOURCE_BATCH) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1000));
        const batch = selection.selected.slice(i, i + SOURCE_BATCH);
        const results = await Promise.all(
          batch.map(async (utxo) => {
            if (utxo.sourceTransaction) {
              return { utxo, sourceTx: utxo.sourceTransaction };
            }
            const hex = await fetchSourceTxHex(utxo.tx_hash);
            return { utxo, sourceTx: Transaction.fromHex(hex) };
          })
        );
        sourceTxs.push(...results);
      }
    } catch (e) {
      // Nothing signed yet — safe to report as a plain failure.
      return {
        status: "broadcast_failed",
        error: `Failed to fetch source transactions: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // ── Build transaction ───────────────────────────────────
    const tx = new Transaction();

    // Add inputs
    for (const { utxo, sourceTx } of sourceTxs) {
      tx.addInput({
        sourceTransaction: sourceTx,
        sourceOutputIndex: utxo.tx_pos,
        unlockingScriptTemplate: new P2PKH().unlock(privateKey),
      });
    }

    // Add contributor payout outputs
    for (const share of shares) {
      tx.addOutput({
        lockingScript: new P2PKH().lock(share.address),
        satoshis: share.sats,
      });
    }

    // Add OP_RETURN metadata output
    const opReturnScript = new Script();
    opReturnScript.writeOpCode(OP.OP_FALSE);
    opReturnScript.writeOpCode(OP.OP_RETURN);

    // Shared on-chain boot audit record — same shape as the server-funded path
    // (see src/lib/boot-audit.ts). funded:"booter" = this is a client-paid boot.
    const auditPayload = bootAuditPayload({
      postId,
      booter: userAddress,
      funded: "booter",
      total: bootPriceSats,
      postCid,
    });
    opReturnScript.writeBin(Array.from(new TextEncoder().encode(auditPayload)));

    tx.addOutput({
      lockingScript: opReturnScript as import("@bsv/sdk").LockingScript,
      satoshis: 0,
    });

    // Change output back to user — track its index for 0-conf chaining
    const changeOutputIndex = tx.outputs.length;
    tx.addOutput({
      lockingScript: new P2PKH().lock(userAddress),
      change: true,
    });

    // ── Fee calculation and signing ─────────────────────────
    // 110 sat/kb. ARC floor is 100, but tx.fee() sizes the fee pre-signing while
    // DER signature length varies (71/72 bytes), so 100 can land 1 sat under the
    // floor after signing → ARC error 465. 110 adds rounding headroom (verified
    // during genesis seeding: 0 rejections at 110 vs ~11% at 100).
    await tx.fee(new SatoshisPerKilobyte(110));
    await tx.sign();

    // If the fee consumed all remaining funds the change output will have 0 sats.
    // A 0-sat output is non-standard on BSV — remove it to avoid broadcast rejection.
    // (Removing an output after signing would invalidate SIGHASH_ALL signatures,
    // so re-sign in that case.)
    let hasChangeOutput = true;
    const changeOutputAfterFee = tx.outputs[changeOutputIndex];
    if (!changeOutputAfterFee?.satoshis || changeOutputAfterFee.satoshis <= 0) {
      tx.outputs.splice(changeOutputIndex, 1);
      hasChangeOutput = false;
      await tx.sign();
    }

    // ── Sign the boot-confirm body for THIS txid, then record BEFORE broadcast ─
    // From here on the payment owns its coins: it is never rebuilt, only re-sent.
    const txid = tx.id("hex") as string;
    const rawTx = tx.toHex();
    const confirm = buildBootConfirmBody(privateKey, postId, txid, rawTx, booterName);
    const entry = recordBeforeBroadcast({
      tx,
      address: userAddress,
      kind: "boot",
      inputs: selection.selected,
      changeIndex: hasChangeOutput ? changeOutputIndex : null,
      postId,
      confirm,
    });
    if (!entry) {
      return {
        status: "error",
        error: "Could not save the payment record on this device — nothing was sent.",
      };
    }

    // ── Broadcast + classify (short same-tx re-send while orphan-held) ──
    const classified = await sendWithOrphanResend(tx, "clientSideBoot", () =>
      onStatus?.("retrying")
    );
    const applied = applyOutcome(entry, classified);

    switch (applied.kind) {
      case "live":
        if (classified.outcome === "already_known") {
          console.log(`[clientSideBoot] Already in mempool (idempotent success): ${txid}`);
        }
        return { status: "success", txid, rawTx };
      case "pending":
        console.log(
          `[clientSideBoot] Payment ${applied.txid} not yet accepted (${classified.outcome}) — held in send ledger, will re-send the same tx`
        );
        return { status: "pending", txid: applied.txid };
      case "rejected":
        return { status: "broadcast_failed", error: `Rejected by the network: ${applied.detail}` };
      case "conflict_foreign":
        return {
          status: "broadcast_failed",
          error:
            "These coins were already spent by another payment (another tab or device?). Nothing was rebuilt or re-sent.",
        };
    }
  } catch (e) {
    return {
      status: "error",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ── UTXO Consolidation ─────────────────────────────────────────

/** Minimum UTXO value worth including in consolidation.
 * At 100 sat/kb, each P2PKH input costs ~15 sats. Set to 16 so any UTXO
 * that covers its own inclusion fee gets swept. */
const DUST_THRESHOLD = 16;

/**
 * Consolidate all UTXOs into a single output.
 * Uses ARC (SDK default) at 110 sat/kb — consistent with all other tx paths.
 *
 * Called automatically when clientSideBoot returns 'needs_consolidation'.
 * The user sees "Preparing..." while this runs. Follows the same send-ledger
 * rules as a boost: recorded before broadcast, never rebuilt; a held
 * consolidation returns `pending` (its output isn't chainable until live).
 *
 * @param onStatus - Optional callback; called with "preparing" when consolidation starts
 */
export async function consolidateUtxos(
  wif: string,
  userAddress: string,
  onStatus?: (status: "preparing") => void
): Promise<ClientBootResult> {
  const release = await acquireTxMutex();

  try {
    const { Transaction, PrivateKey, P2PKH, SatoshisPerKilobyte } = await getBsvSdk();

    let privateKey: InstanceType<typeof PrivateKey>;
    try {
      privateKey = PrivateKey.fromWif(wif);
    } catch {
      return { status: "error", error: "Invalid private key" };
    }

    onStatus?.("preparing");

    try {
      await _resolveInner();
    } catch (e) {
      console.warn("[consolidateUtxos] pending-send resolve failed (continuing):", e);
    }
    // An unresolved consolidation already owns these coins — don't sign another.
    const pendingConsolidation = getSendLedger()
      .unresolved()
      .find((e) => e.kind === "consolidation" && e.address === userAddress);
    if (pendingConsolidation) {
      return { status: "pending", txid: pendingConsolidation.txid };
    }

    const utxos = excludeOrdinalDust(await fetchUtxos(userAddress));

    if (utxos.length <= 1) {
      return { status: "success", txid: "" }; // nothing to consolidate
    }

    // Filter by dust threshold only. No height filtering — at 100 sat/kb
    // (GorillaPool's minimum), all txs confirm in the next block.
    // Safety cap at 200 inputs to prevent pathologically large transactions.
    const MAX_CONSOLIDATION_SWEEP = 200;
    const spendable = utxos
      .filter((u) => u.value >= DUST_THRESHOLD)
      .slice(0, MAX_CONSOLIDATION_SWEEP);
    const dustDropped = utxos.length - spendable.length;
    if (dustDropped > 0) {
      console.log(
        `[consolidateUtxos] Excluded ${dustDropped} dust UTXOs (below ${DUST_THRESHOLD} sats) from sweep`
      );
    }
    if (spendable.length <= 1) {
      return { status: "success", txid: "" };
    }

    const total = spendable.reduce((sum, u) => sum + u.value, 0);
    console.log(
      `[consolidateUtxos] Sweeping ${spendable.length} UTXOs (${total} sats) for ${userAddress}`
    );

    const tx = new Transaction();

    // Fetch source transactions in small batches to respect WoC rate limits (~3 req/s).
    // Inter-batch delay prevents 429s when sweeping many UTXOs.
    const BATCH_SIZE = 5;
    const sourceTxs: Array<{ utxo: ClientUtxo; sourceTx: InstanceType<typeof Transaction> }> = [];
    try {
      for (let i = 0; i < spendable.length; i += BATCH_SIZE) {
        if (i > 0) await new Promise((r) => setTimeout(r, 1000));
        const batch = spendable.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (utxo) => {
            if (utxo.sourceTransaction) return { utxo, sourceTx: utxo.sourceTransaction };
            const hex = await fetchSourceTxHex(utxo.tx_hash);
            return { utxo, sourceTx: Transaction.fromHex(hex) };
          })
        );
        sourceTxs.push(...results);
      }
    } catch (e) {
      return {
        status: "broadcast_failed",
        error: `Failed to fetch source transactions: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    for (const { utxo, sourceTx } of sourceTxs) {
      tx.addInput({
        sourceTransaction: sourceTx,
        sourceOutputIndex: utxo.tx_pos,
        unlockingScriptTemplate: new P2PKH().unlock(privateKey),
      });
    }

    // Single change output back to self
    tx.addOutput({
      lockingScript: new P2PKH().lock(userAddress),
      change: true,
    });

    // 110 sat/kb — uniform rate across all tx paths (ARC floor is 100; the extra
    // 10 absorbs pre-signing fee-rounding vs variable DER sig length → avoids the
    // 1-sat ARC error-465 rejection).
    await tx.fee(new SatoshisPerKilobyte(110));
    await tx.sign();

    // Record BEFORE broadcast — the consolidation now owns every swept coin.
    // (A held consolidation keeps them reserved; the 24h hard release bounds the
    // lockout the old "no optimistic blacklisting" note worried about.)
    const entry = recordBeforeBroadcast({
      tx,
      address: userAddress,
      kind: "consolidation",
      inputs: spendable,
      changeIndex: 0,
    });
    if (!entry) {
      return {
        status: "error",
        error: "Could not save the payment record on this device — nothing was sent.",
      };
    }

    const classified = await sendWithOrphanResend(tx, "consolidateUtxos");
    const applied = applyOutcome(entry, classified);
    const txid = entry.txid;

    switch (applied.kind) {
      case "live":
        console.log(
          `[consolidateUtxos] ${classified.outcome === "already_known" ? "Already in mempool" : "Success"}: ${spendable.length} UTXOs → 1, txid=${txid}`
        );
        return { status: "success", txid };
      case "pending":
        return { status: "pending", txid: applied.txid };
      case "rejected":
        console.error("[consolidateUtxos] Broadcast rejected:", classified);
        return { status: "broadcast_failed", error: `Rejected by the network: ${applied.detail}` };
      case "conflict_foreign":
        console.error("[consolidateUtxos] Inputs spent elsewhere:", classified);
        return {
          status: "broadcast_failed",
          error: "These coins were already spent by another payment. Nothing was rebuilt.",
        };
    }
  } catch (e) {
    console.error("[consolidateUtxos] Error:", e);
    return { status: "error", error: e instanceof Error ? e.message : String(e) };
  } finally {
    release();
  }
}

// ── Boot confirm (shared by useBoot and the resolver) ─────────

export type ConfirmOutcome =
  /** Server recorded it (200) or already had it (409 "already recorded"). */
  | "recorded"
  /** Server can't see it live yet (202) — resolver retries later. */
  | "pending"
  /** Server's re-broadcast saw a conflict (409 TX_CONFLICT) — NO rebuild; resolver retries. */
  | "conflict"
  /** Transient (429 / 5xx / network) or an unrecognised 4xx — resolver retries the same body later (with backoff). */
  | "retry"
  /**
   * Finalised unrecorded: a deterministic server refusal (400 / 401 / 404 /
   * 422 other than legacy TX_REJECTED — the same body can never succeed), or
   * the 24h expiry. Inputs stay reserved (the coins were spent). Never rebuilt.
   */
  | "failed"
  /** No stored confirm body for this txid. */
  | "missing";

/** First confirm backoff step and its cap (doubles per unrecorded HTTP answer). */
export const CONFIRM_BACKOFF_BASE_MS = 60_000;
export const CONFIRM_BACKOFF_MAX_MS = 30 * 60_000;

interface ConfirmAttempt {
  outcome: ConfirmOutcome;
  /**
   * The server gave a REAL answer (any HTTP response except 429 / 5xx). Only
   * then may the 24h expiry act on this entry — an offline pass must never
   * finalise a recordable boost (M1).
   */
  answered: boolean;
}

/**
 * Deterministic boot-confirm refusals: the stored, signed body can NEVER be
 * accepted (bad body / format / rawTx, invalid signature, post not found,
 * unsigned post, invalid creator pubkey, BOOT_UNDERPAID). 422 is decided by the
 * route's STRUCTURED code: only the legacy `TX_REJECTED` (an old server's
 * verdict on its own plain-hex re-broadcast) stays retryable.
 */
function isTerminalConfirmRefusal(status: number, code: string | undefined): boolean {
  if (status === 400 || status === 401 || status === 404) return true;
  if (status === 422) return code !== "TX_REJECTED";
  return false;
}

const _confirmInFlight = new Map<string, Promise<ConfirmAttempt>>();

/**
 * POST the STORED, pre-signed boot-confirm body for a live payment, exactly as
 * signed (idempotent — the server's txid replay guard answers 409 on repeats).
 * Single-flight per txid. Updates the ledger. Never rebuilds anything.
 * Ignores the backoff (it is the caller's decision to post now: the boost just
 * went live, or the resolver found it due).
 */
export function postBootConfirm(txid: string): Promise<ConfirmOutcome> {
  return _confirmOnce(txid).then((a) => a.outcome);
}

function _confirmOnce(txid: string): Promise<ConfirmAttempt> {
  const existing = _confirmInFlight.get(txid);
  if (existing) return existing;
  const p = _postBootConfirm(txid).finally(() => _confirmInFlight.delete(txid));
  _confirmInFlight.set(txid, p);
  return p;
}

async function _postBootConfirm(txid: string): Promise<ConfirmAttempt> {
  const ledger = getSendLedger();
  const entry = ledger.get(txid);
  if (!entry?.confirm) return { outcome: "missing", answered: false };
  if (entry.state === "confirmed") {
    return { outcome: entry.unrecorded ? "failed" : "recorded", answered: true };
  }

  let res: Response;
  try {
    res = await fetch("/api/boot-confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry.confirm),
    });
  } catch (e) {
    // Offline: no server load, so no backoff — and not an answer (no expiry).
    console.warn("[postBootConfirm] network error — will retry same body later:", e);
    return { outcome: "retry", answered: false };
  }

  const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string };
  const note =
    `confirm ${res.status}${data.code ? ` ${data.code}` : ""}: ${data.error ?? ""}`.slice(0, 200);
  /** Not recorded yet: keep the entry live, back off before the next POST. */
  const backOff = (outcome: ConfirmOutcome, answered: boolean): ConfirmAttempt => {
    const failures = (ledger.get(txid)?.confirmFailures ?? 0) + 1;
    const delay = Math.min(CONFIRM_BACKOFF_BASE_MS * 2 ** (failures - 1), CONFIRM_BACKOFF_MAX_MS);
    ledger.update(txid, { note, confirmFailures: failures, nextConfirmAt: Date.now() + delay });
    return { outcome, answered };
  };

  if (res.status === 200) {
    ledger.setState(txid, "confirmed");
    return { outcome: "recorded", answered: true };
  }
  if (res.status === 409) {
    if (data.code === "TX_CONFLICT") {
      console.error("[postBootConfirm] TX_CONFLICT — NOT rebuilding; will re-check later", data);
      return backOff("conflict", true);
    }
    ledger.setState(txid, "confirmed");
    return { outcome: "recorded", answered: true };
  }
  if (res.status === 202) return backOff("pending", true);
  if (res.status === 429 || res.status >= 500) return backOff("retry", false);
  if (isTerminalConfirmRefusal(res.status, data.code)) {
    // The same signed body can never be accepted, so re-posting only burns the
    // rate limit (and an ARC call each). Finalise unrecorded; the inputs STAY
    // reserved (confirmed) — the coins were spent. Never rebuilt.
    console.error(
      "[postBootConfirm] confirm refused permanently — not retrying:",
      res.status,
      data
    );
    ledger.setState(txid, "confirmed", { unrecorded: true, note });
    return { outcome: "failed", answered: true };
  }
  // Any other 4xx (incl. a legacy 422 TX_REJECTED): this entry is LIVE — the
  // client saw the network accept it — so the money has moved. Keep the entry
  // live and keep re-posting the SAME body (with backoff); the 24h ledger
  // expiry (after a final answered attempt) finalises it.
  console.warn("[postBootConfirm] confirm refused — will retry same body later:", res.status, data);
  return backOff("retry", true);
}

// ── Pending-send resolver ─────────────────────────────────────

/**
 * Caller must hold the tx mutex. For every unresolved ledger entry: re-send
 * pending/held ones byte-identically (EF hex — see below), apply the classified
 * outcome, and record live boosts once. THEN apply the 24h expiry — only to
 * entries attempted in this pass (M1: expiring first would release a payment
 * the network now says is live, or write off a live boost as unrecorded
 * without a single confirm attempt).
 *
 * Why EF: a held tx's parent is, by definition, not yet known to ARC. Plain hex
 * forces ARC to look the parent up; Extended Format (BRC-30) carries each
 * input's source satoshis + locking script so ARC can validate it directly.
 * `Transaction.fromHexEF(ef)` round-trips to the same txid and re-serializes to
 * the same EF when the SDK's ARC broadcaster calls `toHexEF()`.
 */
async function _resolveInner(nudgePostId?: number): Promise<{ unresolved: number }> {
  const ledger = getSendLedger();
  ledger.prune();

  /**
   * txids the NETWORK actually answered about in THIS pass (or unsendable).
   * Only these may expire: an offline pass (fetch throwing, ARC unreachable,
   * 429/5xx) must not release a held entry or write off a live one (M1).
   */
  const attempted = new Set<string>();
  /** txids whose stored confirm body was POSTed in THIS pass. */
  const confirmTried = new Set<string>();

  /** Confirm POST, honouring the per-entry backoff unless the user nudged this post. */
  const confirmIfDue = async (e: SendEntry) => {
    confirmTried.add(e.txid);
    const due = !e.nextConfirmAt || Date.now() >= e.nextConfirmAt;
    if (!due && e.postId !== nudgePostId) return;
    const a = await _confirmOnce(e.txid);
    if (a.answered) attempted.add(e.txid);
  };

  const { Transaction } = await getBsvSdk();
  for (const entry of ledger.unresolved()) {
    // Re-read: an earlier iteration (conflict follow) may have changed it.
    const e = ledger.get(entry.txid);
    if (!e || !isUnresolved(e)) continue;

    if (e.state === "pending" || e.state === "held") {
      let tx: BsvTx;
      try {
        tx = e.ef ? Transaction.fromHexEF(e.ef) : Transaction.fromHex(e.rawTx);
      } catch (err) {
        // Can never be sent — counts as attempted so the 24h bound still frees it.
        attempted.add(e.txid);
        console.error("[resolvePendingSends] stored tx unparseable — leaving for expiry:", err);
        continue;
      }
      // A `pending` entry found here was sent before but its answer was never
      // recorded (tab died mid-send) — that counts as a non-answer (H2).
      if (e.state === "pending" && !e.hadNonAnswer) {
        ledger.update(e.txid, { hadNonAnswer: true });
      }
      const classified = await sendOnce(tx);
      if (networkAnswered(classified)) attempted.add(e.txid);
      applyOutcome(e, classified);
    }

    const now = ledger.get(e.txid);
    if (now?.state === "live" && now.kind === "boot" && now.confirm) {
      await confirmIfDue(now);
    } else if (now?.state === "live") {
      // Live without a confirm body: nothing to record; nothing more to try.
      attempted.add(now.txid);
    }
  }
  // Conflict-follow may have revived an entry to live after its turn passed —
  // every live boost gets at least one confirm POST before it can expire.
  for (const e of ledger.unresolved()) {
    if (e.state === "live" && e.kind === "boot" && e.confirm && !confirmTried.has(e.txid)) {
      await confirmIfDue(e);
    }
  }
  // 24h hard bound — AFTER the final re-send / confirm, attempted entries only.
  ledger.expire(attempted);
  return { unresolved: ledger.unresolved().length };
}

let _resolving: Promise<{ unresolved: number }> | null = null;

/**
 * Re-send every unresolved signed payment (same bytes) and record live boosts.
 * Idempotent and single-flight: concurrent callers share one run, and it holds
 * the tx mutex so it never races a boost being built. Needs NO private key —
 * everything it sends was signed (and its confirm body pre-signed) at boost time.
 * Run on app load, before each boost (inside clientSideBoot), and every ~60s
 * while anything is unresolved (see BootContext).
 */
export function resolvePendingSends(opts?: {
  /** User tapped this post: post its confirm now even if backoff says wait. */
  nudgePostId?: number;
}): Promise<{ unresolved: number }> {
  if (_resolving) return _resolving;
  _resolving = (async () => {
    const release = await acquireTxMutex();
    try {
      return await _resolveInner(opts?.nudgePostId);
    } catch (e) {
      console.warn("[resolvePendingSends] failed:", e);
      return { unresolved: hasUnresolvedSends() ? 1 : 0 };
    } finally {
      release();
    }
  })().finally(() => {
    _resolving = null;
  });
  return _resolving;
}
