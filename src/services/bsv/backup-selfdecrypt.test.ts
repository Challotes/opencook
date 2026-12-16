import { describe, expect, it } from "vitest";
import { generateBackupHtml } from "./backup-template";
import { encryptWif, LEGACY_PBKDF2_ITERATIONS, MAX_ITERS, MIN_ITERS } from "./crypto";

/**
 * CAN A RECOVERY FILE OPEN ITSELF?
 *
 * The decrypt script is FROZEN into every recovery file at save time. If it
 * cannot read the blob it carries, the backup has never worked and nothing
 * says so until somebody tries to recover an account. So this test does not
 * inspect the markup: it EXTRACTS the decrypt code the file actually ships and
 * RUNS it — against the real `encryptWif` output (V1 in R1), a hand-built V2
 * blob at 600k (the R2→R1 rollback-safety property), a legacy V1 blob, a
 * wrong passphrase and junk.
 *
 * If the encryption format changes, this test fails until the template can
 * read it. Do not weaken it to a string match.
 *
 * Adapted from b0ase/openbook@5278c33.
 */

/**
 * Pull the shipped decrypt implementation out of the generated file. Anchored
 * on the two stable declarations that bracket it, so the test breaks loudly if
 * the block is restructured rather than silently testing nothing.
 */
function extractDecrypt(
  html: string
): (blob: string, passphrase: string) => Promise<string | null> {
  const start = html.indexOf("const LEGACY_PBKDF2_ITERATIONS");
  const end = html.indexOf("async function handleDecrypt");
  expect(start, "decrypt block not found in generated file").toBeGreaterThan(-1);
  expect(end, "handleDecrypt anchor not found in generated file").toBeGreaterThan(start);

  // The block is emitted raw inside <script> (not HTML-escaped), so run it as is.
  const code = html.slice(start, end);
  return new Function("blob", "passphrase", `${code}\nreturn decryptStr(blob, passphrase);`) as (
    blob: string,
    passphrase: string
  ) => Promise<string | null>;
}

const WIF = "L1YfMhrPTuLXcYRZmYFuXjhPHYUAQyQFtpTMaKgVpJbXWnKMFhbe";
const PASSPHRASE = "correct horse battery staple";

function fileFor(encrypted: string): string {
  return generateBackupHtml({
    name: "anon_test",
    address: "19j9p7Y8kmvmdAvkNfbLaygKAu3igr2mCH",
    wif_encrypted: encrypted,
    pathType: "save",
    createdAt: "2026-08-16T13:00:00.000Z",
  });
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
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
    ["encrypt"]
  );
}

/** Hand-built V1 blob, exactly as the original code wrote it (100k, no header). */
async function v1Encrypt(wif: string, passphrase: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(passphrase, salt, 100_000);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(wif))
  );
  const combined = new Uint8Array(28 + ct.length);
  combined.set(salt, 0);
  combined.set(iv, 16);
  combined.set(ct, 28);
  return `enc:${b64(combined)}`;
}

/** Hand-built V2 blob: ver(1) | iters(4 BE) | salt(16) | iv(12) | ct. */
async function v2Encrypt(
  wif: string,
  passphrase: string,
  iterations = 600_000,
  version = 2
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(passphrase, salt, iterations);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(wif))
  );
  const combined = new Uint8Array(33 + ct.length);
  combined[0] = version;
  new DataView(combined.buffer).setUint32(1, iterations, false);
  combined.set(salt, 5);
  combined.set(iv, 21);
  combined.set(ct, 33);
  return `enc2:${b64(combined)}`;
}

function withHeader(blob: string, mutate: (raw: Uint8Array) => void): string {
  const raw = Uint8Array.from(atob(blob.slice("enc2:".length)), (c) => c.charCodeAt(0));
  mutate(raw);
  return `enc2:${b64(raw)}`;
}

describe("a recovery file can decrypt what the app encrypted", () => {
  it("opens the CURRENT encryptWif output (R1: 'enc:') with the right passphrase", async () => {
    const encrypted = await encryptWif(WIF, PASSPHRASE);
    expect(encrypted.startsWith("enc:"), "R1 writes V1").toBe(true);
    const decrypt = extractDecrypt(fileFor(encrypted));
    await expect(decrypt(encrypted, PASSPHRASE)).resolves.toBe(WIF);
  });

  it("opens a V2 ('enc2:') blob at 600k — the R2→R1 rollback-safety property", async () => {
    const v2 = await v2Encrypt(WIF, PASSPHRASE, 600_000);
    const html = fileFor(v2);
    expect(html).toContain("enc2:");
    const decrypt = extractDecrypt(html);
    await expect(decrypt(v2, PASSPHRASE)).resolves.toBe(WIF);
  });

  it("still opens a LEGACY V1 blob", async () => {
    // Old files exist and cannot be regenerated. V1 support is a description of
    // data in the world — deleting it strands those accounts permanently.
    const v1 = await v1Encrypt(WIF, PASSPHRASE);
    const decrypt = extractDecrypt(fileFor(v1));
    await expect(decrypt(v1, PASSPHRASE)).resolves.toBe(WIF);
  });

  it("returns null for a wrong passphrase rather than throwing (V1 and V2)", async () => {
    const v1 = await encryptWif(WIF, PASSPHRASE);
    await expect(extractDecrypt(fileFor(v1))(v1, "not the passphrase")).resolves.toBeNull();
    const v2 = await v2Encrypt(WIF, PASSPHRASE, 200_000);
    await expect(extractDecrypt(fileFor(v2))(v2, "not the passphrase")).resolves.toBeNull();
  });

  it("returns null for junk, unknown versions and out-of-bounds iterations", async () => {
    const decrypt = extractDecrypt(fileFor(await encryptWif(WIF, PASSPHRASE)));
    const v2 = await v2Encrypt(WIF, PASSPHRASE, 200_000);
    const junk = [
      "",
      "enc:",
      "enc2:",
      "not-encrypted-at-all",
      "enc2:!!!!",
      "enc:aGVsbG8=",
      "enc2:aGVsbG8=",
      withHeader(v2, (r) => {
        r[0] = 99;
      }),
      withHeader(v2, (r) => new DataView(r.buffer).setUint32(1, 4_000_000_000, false)),
      withHeader(v2, (r) => new DataView(r.buffer).setUint32(1, MAX_ITERS + 1, false)),
      withHeader(v2, (r) => new DataView(r.buffer).setUint32(1, MIN_ITERS - 1, false)),
    ];
    for (const j of junk) {
      await expect(decrypt(j, PASSPHRASE)).resolves.toBeNull();
    }
  });

  it("ships the SAME bounds and legacy count as crypto.ts", () => {
    const html = fileFor("enc:x");
    expect(html).toContain(`const LEGACY_PBKDF2_ITERATIONS = ${LEGACY_PBKDF2_ITERATIONS};`);
    expect(html).toContain(`const MIN_ITERS = ${MIN_ITERS};`);
    expect(html).toContain(`const MAX_ITERS = ${MAX_ITERS};`);
    expect(LEGACY_PBKDF2_ITERATIONS).toBe(100_000);
    expect(MAX_ITERS).toBe(2_000_000);
  });
});
