/**
 * AES-256-GCM encryption for BSV WIF keys.
 * Uses Web Crypto API — no external dependencies.
 * The passphrase is never stored — only used to derive the AES key.
 *
 * ── TWO ENVELOPE FORMATS, AND WHY ───────────────────────────────────────────
 *
 * V1  "enc:"  base64( salt(16) ‖ iv(12) ‖ ciphertext )              — 100k iters
 * V2  "enc2:" base64( ver(1) ‖ iters(4 BE) ‖ salt(16) ‖ iv(12) ‖ ciphertext )
 *
 * V1 hardcoded its iteration count. Raising the count would change the derived
 * key, so every existing encrypted identity would fail to decrypt — and fail
 * INDISTINGUISHABLY FROM A WRONG PASSPHRASE, because GCM just rejects the tag.
 *
 * V2 stores the parameters it was encrypted with, so the cost can be raised for
 * new material without stranding old material. Reading is driven by the
 * envelope.
 *
 * ⚠ V1 MUST KEEP DECRYPTING, FOREVER. Encrypted WIFs live in two places outside
 * this app's control: `bfn_keypair_enc` in a browser's localStorage, and
 * recovery files people have already downloaded to disk. Neither can be
 * migrated on our schedule.
 *
 * ── RELEASE PLAN (DECISIONS "PBKDF2 600k: read-both R1, then write R2") ─────
 *
 * R1 (this code) = READ-BOTH. Reads V1 and V2; WRITES STAY V1 ("enc:", 100k)
 * until R2, so a rollback from R2 to R1 can still read anything R2 wrote.
 * Never raise MAX_ITERS or the write cost without a prior release that can
 * already read it. The recovery-file template (backup-template.ts) ships its
 * own copy of this reader and interpolates the bounds below into it.
 */

/** Iterations for NEW material in R1. Still V1 / 100k until R2. */
const WRITE_ITERATIONS_V1 = 100_000;
/** What V1 always used. Never change: it is a description of existing data. */
export const LEGACY_PBKDF2_ITERATIONS = 100_000;
/** Lowest / highest iteration count a V2 envelope may claim (also used by the template). */
export const MIN_ITERS = 1_000;
export const MAX_ITERS = 2_000_000;

const SALT_BYTES = 16;
const IV_BYTES = 12;
const ENCRYPTED_PREFIX = "enc:";
const ENCRYPTED_PREFIX_V2 = "enc2:";
const ENVELOPE_VERSION = 2;

/**
 * Derive an AES-256 key from a passphrase and salt using PBKDF2.
 */
async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase) as BufferSource,
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt.buffer as ArrayBuffer,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Encrypt a WIF string with a passphrase.
 * R1: still writes V1 — "enc:<base64(salt + iv + ciphertext)>" at 100k.
 */
export async function encryptWif(wif: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, WRITE_ITERATIONS_V1);

  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
    key,
    new TextEncoder().encode(wif) as BufferSource
  );

  // Concatenate: salt (16) + iv (12) + ciphertext
  const combined = new Uint8Array(SALT_BYTES + IV_BYTES + ciphertext.byteLength);
  combined.set(salt, 0);
  combined.set(iv, SALT_BYTES);
  combined.set(new Uint8Array(ciphertext), SALT_BYTES + IV_BYTES);

  return ENCRYPTED_PREFIX + btoa(String.fromCharCode(...combined));
}

/**
 * Decrypt a WIF encrypted in either format.
 * Returns the WIF on success, null if the passphrase is wrong or data is bad.
 *
 * Never throws: callers branch on null, and a throw would surface as a crash
 * mid-unlock rather than a "wrong passphrase" message.
 */
export async function decryptWif(encrypted: string, passphrase: string): Promise<string | null> {
  const isV2 = encrypted.startsWith(ENCRYPTED_PREFIX_V2);
  const isV1 = !isV2 && encrypted.startsWith(ENCRYPTED_PREFIX);
  if (!isV1 && !isV2) return null;

  try {
    const data = encrypted.slice((isV2 ? ENCRYPTED_PREFIX_V2 : ENCRYPTED_PREFIX).length);
    const combined = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

    let offset = 0;
    let iterations = LEGACY_PBKDF2_ITERATIONS;

    if (isV2) {
      // Header must be fully present before any of it is read.
      if (combined.length < 5 + SALT_BYTES + IV_BYTES) return null;
      if (combined[0] !== ENVELOPE_VERSION) return null; // a future format we can't read
      iterations = new DataView(
        combined.buffer,
        combined.byteOffset,
        combined.byteLength
      ).getUint32(1, false);
      // Refuse absurd work factors rather than hanging the browser on a crafted
      // envelope claiming four billion iterations.
      if (iterations < MIN_ITERS || iterations > MAX_ITERS) return null;
      offset = 5;
    } else if (combined.length < SALT_BYTES + IV_BYTES) {
      return null;
    }

    const salt = combined.slice(offset, offset + SALT_BYTES);
    const iv = combined.slice(offset + SALT_BYTES, offset + SALT_BYTES + IV_BYTES);
    const ciphertext = combined.slice(offset + SALT_BYTES + IV_BYTES);

    const key = await deriveKey(passphrase, salt, iterations);

    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv.buffer as ArrayBuffer },
      key,
      ciphertext.buffer as ArrayBuffer
    );

    return new TextDecoder().decode(plaintext);
  } catch {
    // Wrong passphrase or corrupted data
    return null;
  }
}

/**
 * Check if a stored value is in encrypted format (either version).
 */
export function isEncrypted(stored: string): boolean {
  return stored.startsWith(ENCRYPTED_PREFIX_V2) || stored.startsWith(ENCRYPTED_PREFIX);
}
