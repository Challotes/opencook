/**
 * The raw legacy-ARC call: the one place a transaction is handed to ARC.
 * Test seam: tests mock this module to stand in for ARC.
 *
 * The URL is PINNED here (DECISIONS "Broadcaster: a switch with the BSV
 * Broadcaster ready but off", step 2) instead of using the SDK default, so an
 * SDK upgrade cannot move where we broadcast. `new ARC(ARC_URL, {})` per call is
 * exactly what @bsv/sdk 2.0.7's `defaultBroadcaster()` builds, so the request
 * and the result shape are unchanged.
 *
 * ARC only. Never point the SDK's `ARC` class at the BSV Broadcaster (wrong
 * path, and a 2xx there is only "received"); it gets its own seam.
 *
 * IMPORTANT: do not add retry logic, error-wrapping, or any additional
 * behaviour here. Callers depend on the EXACT result shape the SDK returns.
 * The SDK is imported dynamically: this module is in the browser bundle,
 * where @bsv/sdk is always loaded on demand.
 */

type BsvTransaction = import("@bsv/sdk").Transaction;

export const ARC_URL = "https://arc.gorillapool.io";

export async function broadcastTx(
  tx: BsvTransaction
): Promise<Awaited<ReturnType<BsvTransaction["broadcast"]>>> {
  const { ARC } = await import("@bsv/sdk");
  return tx.broadcast(new ARC(ARC_URL, {}));
}
