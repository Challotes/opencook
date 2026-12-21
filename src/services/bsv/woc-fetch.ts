/**
 * Bounded WhatsOnChain GET for the SERVER wallet's reads (unspent list, source
 * tx hex). Retries a busy or failing WoC a couple of times instead of failing
 * the whole payment on one 429.
 *
 * Safety rules (DECISIONS "Server wallet: WhatsOnChain read retry"):
 *   - Reads only: every caller uses this BEFORE anything is built, signed,
 *     written to the ledger or broadcast, so a retry can never pay twice.
 *   - ONE overall budget covers every attempt AND the body read. The wallet
 *     runs these reads inside its mutex, so the hold per read stays bounded
 *     (before this, the old 10s timer stopped at the headers and the body read
 *     had no limit at all).
 *   - Retries only on 429, 500/502/503/504 or a network error. Never on other
 *     4xx (a 404 is a real answer) and never after our own budget abort.
 *   - On final failure it returns the last answer (or throws), so callers keep
 *     their existing fail-safe handling unchanged.
 */

export interface WocAnswer {
  status: number;
  ok: boolean;
  text: string;
}

export const WOC_BUDGET_MS = 10_000;
const MAX_ATTEMPTS = 3;
/** Base backoff before retry 1 and retry 2; each gets 50-150% jitter. */
const BACKOFF_MS = [300, 900];
/** Don't start an attempt with less than this left in the budget. */
const MIN_ATTEMPT_MS = 1_000;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

const defaultDeps = {
  // Looked up at CALL time so tests that swap globalThis.fetch are honoured.
  fetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  random: () => Math.random(),
};
let _deps = { ...defaultDeps };

/** Test seam: replace fetch/sleep/now/random. Call with no argument to reset. */
export function __setWocDepsForTests(d?: Partial<typeof defaultDeps>): void {
  _deps = d ? { ..._deps, ...d } : { ...defaultDeps };
}

/** Seconds form only; an HTTP-date or junk is ignored (returns null). */
export function parseRetryAfterMs(value: string | null): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (!/^\d+$/.test(v)) return null;
  const secs = Number(v);
  return Number.isFinite(secs) ? secs * 1000 : null;
}

/**
 * GET `url` and read its body as text, within one overall budget.
 * @param label short, non-identifying name for logs ("unspent" / "tx-hex").
 *              Never put an address or a full URL in it.
 */
export async function wocGetText(
  url: string,
  label: string,
  budgetMs: number = WOC_BUDGET_MS
): Promise<WocAnswer> {
  const deadline = _deps.now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    const remaining = deadline - _deps.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, remaining));
    let answer: WocAnswer | null = null;
    let retryAfterMs: number | null = null;
    let error: unknown = null;
    try {
      const res = await _deps.fetch(url, { signal: controller.signal });
      if (RETRY_STATUS.has(res.status)) {
        retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        // Free the discarded body; we only need the status.
        await res.body?.cancel().catch(() => {});
        answer = { status: res.status, ok: false, text: "" };
      } else {
        // Body read stays inside the same abort signal (the budget).
        answer = { status: res.status, ok: res.ok, text: await res.text() };
      }
    } catch (e) {
      error = e;
    } finally {
      clearTimeout(timer);
    }

    // Our own budget abort: out of time, never retry.
    if (controller.signal.aborted) {
      if (answer) return answer;
      throw error ?? new Error(`WhatsOnChain ${label}: read budget exhausted`);
    }
    if (answer && !RETRY_STATUS.has(answer.status)) return answer;

    // Retryable: 429 / 5xx, or a network error.
    if (attempt >= MAX_ATTEMPTS) {
      if (answer) return answer;
      throw error;
    }
    const base = BACKOFF_MS[attempt - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1];
    let wait = Math.round(base * (0.5 + _deps.random()));
    if (retryAfterMs !== null) wait = Math.max(wait, retryAfterMs);
    if (deadline - _deps.now() - wait < MIN_ATTEMPT_MS) {
      if (answer) return answer;
      throw error;
    }
    const why = answer ? `HTTP ${answer.status}` : "network error";
    console.warn(
      `OpenCook wallet: WoC ${label} ${why}, retry ${attempt}/${MAX_ATTEMPTS - 1} in ${wait}ms`
    );
    await _deps.sleep(wait);
  }
}
