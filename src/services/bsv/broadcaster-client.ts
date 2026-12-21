/**
 * The raw BSV Broadcaster HTTP calls (broadcaster step 5). The counterpart of
 * `broadcast.ts` for legacy ARC: no retries, no classification, no wrapping.
 * The provider (broadcaster-provider.ts) decides what to call and when.
 *
 * ONE pinned instance: Broadcaster state is per instance (verified 2026-12-21:
 * two hosts each answered "not found" for a tx the other had), so every call
 * must go to the same host. The BSV Association's host was chosen (owner,
 * 2026-12-21): a different operator from our legacy ARC (GorillaPool), so one
 * operator's outage cannot take out both. It is already in the CSP.
 *
 * Browser-safe: fetch only, never env or the database. `credentials: "omit"`
 * always: the host answers CORS `*`, which browsers refuse with credentials.
 * Throws only on a network error or an abort; the caller classifies answers.
 */

import type { BroadcasterAnswer } from "@/lib/broadcaster-outcome";

export const BROADCASTER_URL = "https://arcade-us-1.bsvblockchain.tech";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
const defaultFetch: FetchFn = (input, init) => globalThis.fetch(input, init);
let _fetch: FetchFn = defaultFetch;

/** Test seam: replace fetch (no argument = restore). */
export function __setBroadcasterFetchForTests(f?: FetchFn): void {
  _fetch = f ?? defaultFetch;
}

async function call(
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<BroadcasterAnswer> {
  const res = await _fetch(url, { ...init, credentials: "omit", signal });
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { httpStatus: res.status, body };
}

/** Submit a transaction in Extended Format (the only format it accepts). */
export function postTx(efHex: string, signal?: AbortSignal): Promise<BroadcasterAnswer> {
  return call(
    `${BROADCASTER_URL}/tx`,
    { method: "POST", headers: { "Content-Type": "text/plain" }, body: efHex },
    signal
  );
}

/** Read this instance's current row for a txid (404 = it never saw it). */
export function getTx(txid: string, signal?: AbortSignal): Promise<BroadcasterAnswer> {
  if (!/^[0-9a-f]{64}$/.test(txid)) {
    return Promise.reject(new Error("getTx: not a txid"));
  }
  return call(`${BROADCASTER_URL}/tx/${txid}`, { method: "GET" }, signal);
}
