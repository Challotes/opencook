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
// Stored in sessionStorage AND window.name (survives reloads of the same tab even
// when storage is blocked), so the guard works in private/blocked-storage modes.
const RELOAD_GUARD_KEY = "oc_skew_reload_at";
const RELOAD_GUARD_MS = 10_000;

function readGuardTime(): number {
  let last = 0;
  try {
    last = Number(sessionStorage.getItem(RELOAD_GUARD_KEY)) || 0;
  } catch {
    // storage blocked — window.name below
  }
  const m = new RegExp(`^${RELOAD_GUARD_KEY}=(\\d+)`).exec(window.name ?? "");
  return Math.max(last, m ? Number(m[1]) : 0);
}

function writeGuardTime(t: number): void {
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, String(t));
  } catch {
    // ignore — window.name below
  }
  // Don't clobber a name another script/app set for this window.
  if (!window.name || window.name.startsWith(RELOAD_GUARD_KEY)) {
    window.name = `${RELOAD_GUARD_KEY}=${t}`;
  }
}

/** Fired on window just before ANY reload so a half-typed post can save its draft. */
export const BEFORE_RELOAD_EVENT = "oc:before-reload";

function reloadNow(): void {
  window.dispatchEvent(new Event(BEFORE_RELOAD_EVENT));
  window.location.reload();
}

/**
 * Reload the page for a new version, at most once per guard window. Returns true
 * if a reload was scheduled, false if the loop guard blocked it (caller should
 * fall back to its normal failure UI). `delayMs` lets a "refreshing…" notice show.
 * The before-reload event fires at the moment of reload (after the delay), so text
 * typed during the delay is still saved.
 */
export function reloadForNewVersion(delayMs = 0): boolean {
  if (Date.now() - readGuardTime() < RELOAD_GUARD_MS) return false;
  writeGuardTime(Date.now());
  if (delayMs > 0) setTimeout(reloadNow, delayMs);
  else reloadNow();
  return true;
}

/** Refresh for a new version (user tapped the bar): save drafts, then reload. */
export function refreshForNewVersion(): void {
  reloadNow();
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
  if (typeof serverVersion !== "string" || serverVersion === "" || clientVersion === "") {
    return false;
  }
  if (serverVersion === clientVersion) return false;
  // Ids are "<sha8>-<base36 build time>": only a NEWER server counts, so an old
  // instance still running during a deploy overlap can't nag a tab already updated.
  const s = buildTime(serverVersion);
  const c = buildTime(clientVersion);
  return s !== null && c !== null ? s > c : true;
}

function buildTime(id: string): number | null {
  const n = Number.parseInt(id.slice(id.lastIndexOf("-") + 1), 36);
  return Number.isFinite(n) ? n : null;
}

/** Friendly notice shown while the skew reload happens. */
export const UPDATING_NOTICE = "OpenCook was updated — refreshing…";

// A post draft survives the reload here (sessionStorage = same tab/PWA window).
// Tied to the identity address and a short max age so it can't land in another account.
const DRAFT_KEY = "oc_skew_draft";
const DRAFT_MAX_AGE_MS = 15 * 60_000;

export function saveSkewDraft(text: string, address = "", overwrite = true): void {
  try {
    // A draft saved by a stale createPost (the unposted post) must not be replaced
    // by whatever the box holds at reload time.
    if (!overwrite && sessionStorage.getItem(DRAFT_KEY) !== null) return;
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ text, address, ts: Date.now() }));
  } catch {
    // ignore — caller also restores in place if the reload is blocked
  }
}

/**
 * Read AND clear the saved draft (one-shot). Returns null if it is missing, older
 * than 15 min, or was saved for a different identity address.
 */
export function takeSkewDraft(address = ""): string | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (raw === null) return null;
    sessionStorage.removeItem(DRAFT_KEY);
    const v = JSON.parse(raw) as { text?: unknown; address?: unknown; ts?: unknown };
    if (typeof v.text !== "string" || !v.text) return null;
    if (typeof v.ts !== "number" || Date.now() - v.ts > DRAFT_MAX_AGE_MS) return null;
    // No address on either side (saved while locked / not yet known) → drop it:
    // it can't be proven to belong to this account.
    if (!v.address || v.address !== address) return null;
    return v.text;
  } catch {
    return null;
  }
}
