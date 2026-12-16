// Stale-deploy ("version skew") handling, shared by the error boundary, every
// server-action caller, and the "new version" bar. A tab/PWA left open across a
// deploy keeps the OLD bundle; server-action IDs change on every build, so its
// action calls can never succeed again until the page reloads.

/**
 * What Next 16 throws for a stale server action: the client reducer
 * (next/dist/client/components/router-reducer/reducers/server-action-reducer.js)
 * throws `UnrecognizedActionError` (name set in unrecognized-action-error.js) with
 * message `Server Action "<id>" was not found on the server. …` when the response
 * carries the `x-nextjs-action-not-found: 1` header. "Failed to find Server
 * Action" is the server-side log wording, kept from the original error.tsx list.
 * The rest are stale-asset / failed dynamic-import errors — also fixed by a reload.
 */
const SKEW_PATTERNS = [
  "UnrecognizedActionError",
  "was not found on the server",
  "Failed to find Server Action",
  "ChunkLoadError",
  "Loading chunk",
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
];

/** True only for errors a fresh page load fixes. Everything else must NOT reload. */
export function isLikelySkewError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  const haystack = `${typeof name === "string" ? name : ""} ${typeof message === "string" ? message : ""}`;
  return SKEW_PATTERNS.some((p) => haystack.includes(p));
}

// One-shot loop guard: if we already reloaded for skew within this window and
// still hit it, it's a genuine error — stop reloading. Time-based (not a
// permanent flag) so an unrelated skew later in the session can still self-heal.
const RELOAD_GUARD_KEY = "oc_skew_reload_at";
const RELOAD_GUARD_MS = 10_000;

/**
 * Reload the page for a new version, at most once per guard window. Returns true
 * if a reload was scheduled, false if the loop guard blocked it (caller should
 * fall back to its normal failure UI). `delayMs` lets a "refreshing…" notice show.
 */
export function reloadForNewVersion(delayMs = 0): boolean {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY)) || 0;
  } catch {
    // sessionStorage unavailable — single reload attempt, no loop protection.
  }
  if (Date.now() - last < RELOAD_GUARD_MS) return false;
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
  } catch {
    // ignore
  }
  if (delayMs > 0) setTimeout(() => window.location.reload(), delayMs);
  else window.location.reload();
  return true;
}

/** This bundle's build identity (inlined by next.config.ts; "" in dev/tests). */
export const CLIENT_BUILD_ID: string = process.env.NEXT_PUBLIC_BUILD_ID ?? "";

/**
 * True when the server reports a build id that differs from this bundle's. Safe
 * for every missing case (old server without the field, dev/test with no id).
 */
export function isNewVersionAvailable(
  serverVersion: unknown,
  clientVersion: string = CLIENT_BUILD_ID
): boolean {
  return (
    typeof serverVersion === "string" &&
    serverVersion !== "" &&
    clientVersion !== "" &&
    serverVersion !== clientVersion
  );
}

/** Friendly notice shown while the skew reload happens. */
export const UPDATING_NOTICE = "OpenCook was updated — refreshing…";

// A post draft survives the reload here (sessionStorage = same tab/PWA window).
const DRAFT_KEY = "oc_skew_draft";

export function saveSkewDraft(text: string): void {
  try {
    sessionStorage.setItem(DRAFT_KEY, text);
  } catch {
    // ignore — caller also restores in place if the reload is blocked
  }
}

/** Read AND clear the saved draft (one-shot). */
export function takeSkewDraft(): string | null {
  try {
    const v = sessionStorage.getItem(DRAFT_KEY);
    if (v !== null) sessionStorage.removeItem(DRAFT_KEY);
    return v || null;
  } catch {
    return null;
  }
}

/** Fired on window just before a USER-initiated refresh so a half-typed post can save its draft. */
export const BEFORE_RELOAD_EVENT = "oc:before-reload";

/** Refresh for a new version (user tapped the bar): let listeners save drafts, then reload. */
export function refreshForNewVersion(): void {
  window.dispatchEvent(new Event(BEFORE_RELOAD_EVENT));
  window.location.reload();
}
