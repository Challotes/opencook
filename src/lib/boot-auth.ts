/**
 * Server-side verification of the booter's signature on `bootPost` (Phase 0
 * hotfix, H5). Mirrors the paid `/api/boot-confirm` pattern: the client signs a
 * canonical message (`freeBootMessage`), the server verifies it and DERIVES the
 * credited address from the verified pubkey — a client-supplied address is never
 * trusted.
 *
 * Replay: a verified message is remembered until its freshness window has
 * passed, so the same authorization can never be used twice. Keyed on the
 * MESSAGE (postId + address + ts), not on the signature bytes — ECDSA signatures
 * are malleable (a second valid encoding of the same signature exists), so a
 * signature-keyed set could be bypassed. A legitimate client signs a new `ts`
 * for every tap.
 *
 * In-memory, single process (same scope as rate-limit.ts): a restart forgets
 * the set, which re-opens replay only for signatures still inside their 5-min
 * window — and a replay can only re-trigger a boost the SAME identity already
 * authorized for the SAME post, still bounded by its grants and the caps.
 */

import { BOOT_AUTH_WINDOW_MS, freeBootMessage } from "./boot-message";

export interface BootAuth {
  pubkey: string;
  /** Client clock, ms since epoch, as signed. */
  ts: number;
  /** DER hex ECDSA signature over freeBootMessage(postId, address, ts). */
  signature: string;
}

export type BootAuthFailure =
  | "missing" // no auth at all → a tab from before this deploy
  | "malformed"
  | "stale" // ts outside the window (client clock off, or an old capture)
  | "bad_signature"
  | "address_mismatch" // valid signature, but not by the boostedBy identity
  | "replayed";

export type BootAuthResult = { ok: true; address: string } | { ok: false; reason: BootAuthFailure };

const used = new Map<string, number>(); // message → forget-after (ms)

function pruneUsed(now: number): void {
  for (const [k, until] of used) if (until <= now) used.delete(k);
}

/**
 * Verify a `bootPost` authorization. On success the message is consumed (a
 * second call with it returns `replayed`). Nothing is consumed on failure, so a
 * forged request can't poison the set.
 */
export async function verifyBootAuth(
  postId: number,
  boostedBy: string,
  auth: unknown,
  now: number = Date.now()
): Promise<BootAuthResult> {
  if (auth === undefined || auth === null) return { ok: false, reason: "missing" };
  if (typeof auth !== "object") return { ok: false, reason: "malformed" };
  const { pubkey, ts, signature } = auth as Record<string, unknown>;
  if (
    typeof pubkey !== "string" ||
    pubkey.length === 0 ||
    pubkey.length > 200 ||
    typeof signature !== "string" ||
    signature.length === 0 ||
    signature.length > 200 ||
    typeof ts !== "number" ||
    !Number.isSafeInteger(ts)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (Math.abs(now - ts) > BOOT_AUTH_WINDOW_MS) return { ok: false, reason: "stale" };

  let address: string;
  try {
    const { PublicKey, Signature } = await import("@bsv/sdk");
    const pk = PublicKey.fromString(pubkey.trim());
    address = pk.toAddress().toString();
    // The signed message names the DERIVED address, so a signature for one
    // identity can never authorize another.
    const message = freeBootMessage(postId, address, ts);
    const verified = pk.verify(
      Array.from(new TextEncoder().encode(message)),
      Signature.fromDER(signature.trim(), "hex")
    );
    if (!verified) return { ok: false, reason: "bad_signature" };
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
  if (address !== boostedBy.trim()) return { ok: false, reason: "address_mismatch" };

  pruneUsed(now);
  const key = freeBootMessage(postId, address, ts);
  if (used.has(key)) return { ok: false, reason: "replayed" };
  // Remember it until it can no longer pass the freshness check.
  used.set(key, ts + BOOT_AUTH_WINDOW_MS + 1);
  return { ok: true, address };
}

/** Test seam: forget all consumed authorizations. */
export function __resetBootAuthForTests(): void {
  used.clear();
}
