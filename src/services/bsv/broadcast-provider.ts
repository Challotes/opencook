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
import { broadcastTx } from "./broadcast";
import type { SendKind } from "./send-ledger";

type BsvTx = import("@bsv/sdk").Transaction;

export type { SendKind };

export type ProviderResult = ClassifiedBroadcast & { answered: boolean };

export interface BroadcastProvider {
  readonly name: "arc" | "broadcaster";
  send(tx: BsvTx, opts: { timeoutMs?: number }): Promise<ProviderResult>;
}

/** Legacy ARC (GorillaPool), through the raw `broadcastTx` seam. */
export const arcProvider: BroadcastProvider = {
  name: "arc",
  async send(tx) {
    const c = classifyBroadcast(await broadcastTx(tx));
    return { ...c, answered: c.answered === true };
  },
};

/** The provider for a payment of `kind`. ARC for every kind (step 2). */
export function activeProvider(_kind?: SendKind): BroadcastProvider {
  return arcProvider;
}
