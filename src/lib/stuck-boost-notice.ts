/**
 * "Your boost is still confirming" notice (step 5b): which long-unresolved
 * paid boosts have NOT been told to the booster yet on this device.
 * Pure helpers + a tolerant localStorage list. The notice only reads the send
 * ledger and shows text; it never changes a payment.
 */

export const STUCK_BOOST_NOTICE = "Your boost is still confirming. You won't be charged twice.";

/** Show the notice once a paid boost has been unresolved this long. */
export const STUCK_BOOST_AFTER_MS = 30 * 60_000;

export const STUCK_BOOST_SEEN_KEY = "opencook_stuck_boost_notice_v1";
const SEEN_CAP = 50;

/** The stuck txids not yet shown (order kept). */
export function pickUnseenStuckBoosts(
  stuck: readonly string[],
  seen: ReadonlySet<string>
): string[] {
  return stuck.filter((t) => !seen.has(t));
}

/** The seen list with `added` appended, de-duplicated, keeping the newest `cap`. */
export function nextSeenList(
  seen: readonly string[],
  added: readonly string[],
  cap = SEEN_CAP
): string[] {
  const out = seen.filter((t) => !added.includes(t));
  out.push(...added.filter((t, i) => added.indexOf(t) === i));
  return out.slice(Math.max(0, out.length - cap));
}

/** Parse the stored list; anything malformed counts as empty. */
export function parseSeenList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) && v.every((t) => typeof t === "string") ? (v as string[]) : [];
  } catch {
    return [];
  }
}

/** Read the stored seen list; never throws. */
export function readSeenList(storage: Pick<Storage, "getItem"> | undefined): string[] {
  try {
    return parseSeenList(storage?.getItem(STUCK_BOOST_SEEN_KEY) ?? null);
  } catch {
    return [];
  }
}

/** Write the seen list; never throws (a failure only means it may show again on reload). */
export function writeSeenList(
  storage: Pick<Storage, "setItem"> | undefined,
  list: readonly string[]
): void {
  try {
    storage?.setItem(STUCK_BOOST_SEEN_KEY, JSON.stringify(list));
  } catch {
    /* quota / private mode — the in-memory set still prevents repeats */
  }
}
