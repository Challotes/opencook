import { PrivateKey, PublicKey } from "@bsv/sdk";
import { describe, expect, it } from "vitest";
import { isCanonicalPubkey } from "./canonical-pubkey";

describe("isCanonicalPubkey", () => {
  const pub = PrivateKey.fromRandom().toPublicKey();
  const compressed = pub.toString();

  it("accepts the compressed lowercase form the client sends", () => {
    expect(compressed).toMatch(/^0[23]/);
    expect(isCanonicalPubkey(compressed)).toBe(true);
  });

  it("rejects other spellings of the SAME key that the SDK still accepts", () => {
    const upper = compressed.toUpperCase();
    const uncompressed = pub.encode(false, "hex") as string;
    // Sanity: the SDK treats them as the same key / address.
    expect(PublicKey.fromString(upper).toAddress()).toBe(pub.toAddress());
    expect(PublicKey.fromString(uncompressed).toAddress()).toBe(pub.toAddress());
    expect(isCanonicalPubkey(upper)).toBe(false);
    expect(isCanonicalPubkey(uncompressed)).toBe(false);
    // Mixed case: uppercase a single hex letter.
    const fixed = `02${"ab".repeat(32)}`;
    expect(isCanonicalPubkey(fixed)).toBe(true);
    expect(isCanonicalPubkey(`02A${"ab".repeat(32).slice(1)}`)).toBe(false);
  });

  it("rejects wrong length, prefix, characters and non-strings", () => {
    expect(isCanonicalPubkey(compressed.slice(0, 65))).toBe(false);
    expect(isCanonicalPubkey(`${compressed}0`)).toBe(false);
    expect(isCanonicalPubkey(`04${compressed.slice(2)}`)).toBe(false);
    expect(isCanonicalPubkey(`${compressed.slice(0, 65)}g`)).toBe(false);
    expect(isCanonicalPubkey(` ${compressed}`)).toBe(false);
    expect(isCanonicalPubkey("")).toBe(false);
    expect(isCanonicalPubkey(null)).toBe(false);
    expect(isCanonicalPubkey(undefined)).toBe(false);
    expect(isCanonicalPubkey(123)).toBe(false);
  });
});
