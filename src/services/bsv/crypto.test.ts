/**
 * AES-256-GCM WIF encryption (PBKDF2 R1 = read-both).
 *
 * This module is what stands between a stolen `bfn_keypair_enc` value and
 * someone's private key. Two properties are pinned here:
 *   1. R1 still WRITES V1 ("enc:", 100k). R2 must change that test on purpose.
 *   2. R1 READS V2 ("enc2:", iterations in a header), so a rollback from R2 to
 *      R1 can still open anything R2 wrote. V2 blobs are built by an
 *      independent test-local encoder, not by production code.
 *
 * Adapted from b0ase/openbook@00f8af5 (fork's crypto tests).
 */

import { describe, expect, it } from "vitest";
import { decryptWif, encryptWif, isEncrypted, MAX_ITERS, MIN_ITERS } from "./crypto";

// A structurally realistic WIF (never used, never funded).
const WIF = "L1aW4aubDFB7yfras2S1mN3bqg9nwySY8nkoLmJebSLD5BWv3ENZ";
const PASS = "correct horse battery staple";

/** V1 byte offsets: salt(16) + iv(12) + ciphertext. */
const V1_SALT = 0;
const V1_IV = 16;
const V1_CT = 28;
/** V2 byte offsets: version(1) + iterations(4) + salt(16) + iv(12) + ciphertext. */
const V2_SALT = 5;
const V2_IV = 21;
const V2_CT = 33;

function bytesOf(encoded: string): Uint8Array {
  const body = encoded.slice(encoded.indexOf(":") + 1);
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

function reassemble(prefix: string, raw: Uint8Array): string {
  let s = "";
  for (const b of raw) s += String.fromCharCode(b);
  return prefix + btoa(s);
}

async function aesKey(passphrase: string, salt: Uint8Array, iterations: number) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/** Independent V1 decoder (100k, no header) — proves what encryptWif writes. */
async function v1Decrypt(blob: string, passphrase: string): Promise<string> {
  const raw = bytesOf(blob);
  const key = await aesKey(passphrase, raw.slice(V1_SALT, V1_IV), 100_000);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.slice(V1_IV, V1_CT) },
    key,
    raw.slice(V1_CT)
  );
  return new TextDecoder().decode(plain);
}

/** Independent V2 encoder — production code does not write V2 in R1. */
async function v2Encrypt(wif: string, passphrase: string, iterations = 600_000): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(passphrase, salt, iterations);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(wif))
  );
  const combined = new Uint8Array(V2_CT + ct.length);
  combined[0] = 2;
  new DataView(combined.buffer).setUint32(1, iterations, false);
  combined.set(salt, V2_SALT);
  combined.set(iv, V2_IV);
  combined.set(ct, V2_CT);
  return reassemble("enc2:", combined);
}

describe("encryptWif / decryptWif (V1 writer)", () => {
  it("round-trips", async () => {
    const enc = await encryptWif(WIF, PASS);
    expect(await decryptWif(enc, PASS)).toBe(WIF);
  });

  it("R1 writes V1 ('enc:') and an independent 100k decoder reads it", async () => {
    // ⚠ Pins the writer. R2 flips this on purpose — never by accident.
    const enc = await encryptWif(WIF, PASS);
    expect(enc.startsWith("enc:")).toBe(true);
    expect(enc.startsWith("enc2:")).toBe(false);
    expect(await v1Decrypt(enc, PASS)).toBe(WIF);
  });

  it("returns null for the wrong passphrase — never throws", async () => {
    const enc = await encryptWif(WIF, PASS);
    expect(await decryptWif(enc, "wrong passphrase")).toBeNull();
    expect(await decryptWif(enc, "")).toBeNull();
    expect(await decryptWif(enc, `${PASS} `)).toBeNull();
  });

  it("NEVER produces the same ciphertext twice for the same input", async () => {
    // AES-GCM loses confidentiality catastrophically if an IV repeats under one key.
    const a = await encryptWif(WIF, PASS);
    const b = await encryptWif(WIF, PASS);
    expect(a).not.toBe(b);
    expect(await decryptWif(a, PASS)).toBe(WIF);
    expect(await decryptWif(b, PASS)).toBe(WIF);
  });

  it("uses a distinct salt and IV on every call", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 15; i++) {
      const raw = bytesOf(await encryptWif(WIF, PASS));
      seen.add(Array.from(raw.slice(V1_SALT, V1_CT)).join(","));
    }
    expect(seen.size).toBe(15);
  });

  it("REJECTS tampered ciphertext — the GCM tag is doing its job", async () => {
    const raw = bytesOf(await encryptWif(WIF, PASS));
    raw[V1_CT + 2] ^= 0x01;
    expect(await decryptWif(reassemble("enc:", raw), PASS)).toBeNull();
  });

  it("rejects a tampered salt or IV", async () => {
    const base = bytesOf(await encryptWif(WIF, PASS));
    const salt = Uint8Array.from(base);
    salt[V1_SALT] ^= 0xff;
    expect(await decryptWif(reassemble("enc:", salt), PASS)).toBeNull();
    const iv = Uint8Array.from(base);
    iv[V1_IV] ^= 0xff;
    expect(await decryptWif(reassemble("enc:", iv), PASS)).toBeNull();
  });
});

describe("V2 ('enc2:') read support — the R2→R1 rollback safety net", () => {
  it("decrypts a V2 blob at 600k iterations", async () => {
    const enc = await v2Encrypt(WIF, PASS, 600_000);
    expect(await decryptWif(enc, PASS)).toBe(WIF);
  });

  it("uses the iteration count from the header (200k)", async () => {
    const enc = await v2Encrypt(WIF, PASS, 200_000);
    expect(await decryptWif(enc, PASS)).toBe(WIF);
  });

  it("returns null for the wrong passphrase", async () => {
    const enc = await v2Encrypt(WIF, PASS, 200_000);
    expect(await decryptWif(enc, "nope")).toBeNull();
  });

  it("rejects tampered ciphertext, salt, IV or iteration count", async () => {
    const base = bytesOf(await v2Encrypt(WIF, PASS, 200_000));

    const ct = Uint8Array.from(base);
    ct[V2_CT + 2] ^= 0x01;
    expect(await decryptWif(reassemble("enc2:", ct), PASS)).toBeNull();

    const salt = Uint8Array.from(base);
    salt[V2_SALT] ^= 0xff;
    expect(await decryptWif(reassemble("enc2:", salt), PASS)).toBeNull();

    const iv = Uint8Array.from(base);
    iv[V2_IV] ^= 0xff;
    expect(await decryptWif(reassemble("enc2:", iv), PASS)).toBeNull();

    const iters = Uint8Array.from(base);
    new DataView(iters.buffer).setUint32(1, 150_000, false); // claim a different cost
    expect(await decryptWif(reassemble("enc2:", iters), PASS)).toBeNull();
  });

  it("refuses an absurd iteration count instead of hanging", async () => {
    const raw = bytesOf(await v2Encrypt(WIF, PASS, 200_000));
    new DataView(raw.buffer).setUint32(1, 4_000_000_000, false);
    expect(await decryptWif(reassemble("enc2:", raw), PASS)).toBeNull();
  });

  it("refuses iteration counts outside [MIN_ITERS, MAX_ITERS]", async () => {
    const raw = bytesOf(await v2Encrypt(WIF, PASS, 200_000));
    new DataView(raw.buffer).setUint32(1, MAX_ITERS + 1, false);
    expect(await decryptWif(reassemble("enc2:", raw), PASS)).toBeNull();
    new DataView(raw.buffer).setUint32(1, MIN_ITERS - 1, false);
    expect(await decryptWif(reassemble("enc2:", raw), PASS)).toBeNull();
  });

  it("refuses an unknown future envelope version", async () => {
    const raw = bytesOf(await v2Encrypt(WIF, PASS, 200_000));
    raw[0] = 99;
    expect(await decryptWif(reassemble("enc2:", raw), PASS)).toBeNull();
  });

  it("refuses a truncated V2 blob", async () => {
    const raw = bytesOf(await v2Encrypt(WIF, PASS, 200_000));
    expect(await decryptWif(reassemble("enc2:", raw.slice(0, V2_IV + 4)), PASS)).toBeNull();
  });

  it("recognises V2 as encrypted", async () => {
    expect(isEncrypted(await v2Encrypt(WIF, PASS, 200_000))).toBe(true);
  });
});

describe("decryptWif — malformed input never throws", () => {
  it.each([
    ["", "empty"],
    ["not encrypted at all", "no prefix"],
    ["enc:", "V1 prefix only"],
    ["enc2:", "V2 prefix only"],
    ["enc:!!!not base64!!!", "invalid base64"],
    ["enc2:!!!not base64!!!", "invalid base64 V2"],
    ["enc:aGVsbG8=", "valid base64, too short for salt+iv"],
    ["enc2:aGVsbG8=", "valid base64, too short for a V2 header"],
    ["enc:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "all zeros"],
  ])("returns null for %j (%s)", async (input) => {
    await expect(decryptWif(input, PASS)).resolves.toBeNull();
  });
});

describe("isEncrypted", () => {
  it("distinguishes encrypted from plaintext storage", async () => {
    expect(isEncrypted(await encryptWif(WIF, PASS))).toBe(true);
    expect(isEncrypted(WIF)).toBe(false);
    expect(isEncrypted("")).toBe(false);
  });
});

describe("passphrase handling", () => {
  it("handles unicode and long passphrases", async () => {
    for (const pass of ["🔐 パスフレーズ ✓", "x".repeat(500), "  spaces  matter  "]) {
      const enc = await encryptWif(WIF, pass);
      expect(await decryptWif(enc, pass)).toBe(WIF);
    }
  });

  it("is case sensitive", async () => {
    const enc = await encryptWif(WIF, "MyPassphrase");
    expect(await decryptWif(enc, "mypassphrase")).toBeNull();
  });
});
