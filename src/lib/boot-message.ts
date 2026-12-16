/**
 * Canonical message a booter signs to authenticate a paid boot at
 * `/api/boot-confirm`. The booter's identity key signs this string; the server
 * verifies the signature and derives the credited address from the verified
 * pubkey — so the client cannot forge boot attribution (see SECURITY_AUDIT.md
 * C3 / Step 7).
 *
 * SINGLE SOURCE OF TRUTH — both the client (`useBoot`) and the server
 * (`boot-confirm`) MUST build the signed string from this function. Any drift
 * (separator, ordering, trim) silently fails signature verification and 401s
 * EVERY real paid boot, so this is deliberately tiny and shared.
 *
 * Binds `postId` (cross-post replay defense) and `txid` (commits to the exact
 * tx bytes/outputs — the server independently re-derives txid from rawTx before
 * trusting it, so signing txid transitively binds to the broadcast outputs).
 */
export function bootConfirmMessage(postId: number, txid: string): string {
  return `boot:${postId}:${txid.trim()}`;
}

/**
 * How far a free-boot authorization timestamp may be from the server's clock
 * (either direction). Bounds how long a captured signature is worth replaying;
 * the server's in-memory replay set covers the rest of the window.
 */
export const BOOT_AUTH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Canonical message a booter signs to authorize `bootPost` (the server action
 * that may spend the SERVER wallet on a free boost, or consume the per-IP
 * free-boost bucket). Before this, `bootPost` trusted a client-supplied
 * `boostedBy` address, so anyone could spend another identity's free grants.
 *
 * The server verifies the ECDSA signature, DERIVES the address from the verified
 * pubkey (it must equal `boostedBy`), checks `ts` is within BOOT_AUTH_WINDOW_MS,
 * and refuses a message it has already accepted (replay). Same single-source
 * rule as bootConfirmMessage: client (`useBoot`) and server (`bootPost`) both
 * build the string here, or every free boost fails verification.
 *
 * Binds postId (cross-post replay), the address (cross-identity), and ts (time).
 * The `free-boot:` prefix keeps it distinct from the paid `boot:` message.
 */
export function freeBootMessage(postId: number, address: string, ts: number): string {
  return `free-boot:${postId}:${address.trim()}:${ts}`;
}
