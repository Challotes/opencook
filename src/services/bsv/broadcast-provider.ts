/**
 * Which service a signed payment is broadcast through, and how its answer is
 * read. DECISIONS "Broadcaster: a switch with the BSV Broadcaster ready but off"
 * (step 2: one provider, ARC, behaviour unchanged).
 *
 * ⚠ This module ships in the BROWSER bundle (send-flow → client-boot). It must
 * never read env vars or the database. A later step injects the chosen
 * provider (server: process state; browser: a value the server sends).
 * Unknown or missing → ARC.
 *
 * A provider's `send` returns a classified answer and MAY throw. `sendOnce`
 * (send-flow.ts) owns the deadline and the never-throw rule for every
 * provider. Every result a provider returns MUST set `answered` (did the
 * network really answer about this tx?); it decides whether the 24h bound may
 * release a payment, so it must never be left to the ARC fallback rule.
 */

import { type ClassifiedBroadcast, classifyBroadcast } from "@/lib/broadcast-outcome";
import { processGlobal } from "@/lib/process-global";
import { broadcastTx } from "./broadcast";
import type { SendKind } from "./send-ledger";

type BsvTx = import("@bsv/sdk").Transaction;

export type { SendKind };

export type ProviderResult = ClassifiedBroadcast & {
  answered: boolean;
  provider: "arc" | "broadcaster";
};

export interface BroadcastProvider {
  readonly name: "arc" | "broadcaster";
  send(tx: BsvTx, opts: { timeoutMs?: number }): Promise<ProviderResult>;
}

/** Legacy ARC (GorillaPool), through the raw `broadcastTx` seam. */
export const arcProvider: BroadcastProvider = {
  name: "arc",
  async send(tx) {
    const c = classifyBroadcast(await broadcastTx(tx));
    return { ...c, answered: c.answered === true, provider: "arc" };
  },
};

/**
 * Kinds that MAY ever be moved off ARC (broadcaster step 6): the server's own
 * payments only. Paid boosts and consolidations are built in the browser and
 * stay on ARC until boot-confirm (step 7) and their own gates; this list is
 * enforced HERE, whoever sets the selection.
 */
export const MOVABLE_KINDS: ReadonlySet<SendKind> = new Set<SendKind>(["post_log", "free_boot"]);

interface ProviderSelection {
  provider: BroadcastProvider | null;
  kinds: Set<SendKind>;
}
/** One per process (both server runtimes). Empty = ARC for everything. */
const selection = (): ProviderSelection =>
  processGlobal<ProviderSelection>("broadcast_selection", () => ({
    provider: null,
    kinds: new Set(),
  }));

/**
 * Server-only: route `kinds` through `provider`. The provider is INJECTED so
 * this (browser-bundled) module never imports the Broadcaster adapter. Kinds
 * outside MOVABLE_KINDS are dropped.
 */
export function setProviderSelection(
  provider: BroadcastProvider | null,
  kinds: Iterable<SendKind>
): void {
  const s = selection();
  s.provider = provider;
  s.kinds = new Set([...kinds].filter((k) => MOVABLE_KINDS.has(k)));
}

/** Test seam. */
export function __resetProviderSelectionForTests(): void {
  setProviderSelection(null, []);
}

/** The provider for a payment of `kind`: ARC unless the server selected another for it. */
export function activeProvider(kind?: SendKind): BroadcastProvider {
  const s = selection();
  if (kind && s.provider && MOVABLE_KINDS.has(kind) && s.kinds.has(kind)) return s.provider;
  return arcProvider;
}
