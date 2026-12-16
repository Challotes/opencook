import { PrivateKey } from "@bsv/sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { __resetBootAuthForTests, type BootAuth, verifyBootAuth } from "./boot-auth";
import { BOOT_AUTH_WINDOW_MS, freeBootMessage } from "./boot-message";

const key = PrivateKey.fromRandom();
const pubkey = key.toPublicKey().toString();
const address = key.toPublicKey().toAddress().toString();
const other = PrivateKey.fromRandom();
const otherAddress = other.toPublicKey().toAddress().toString();
const NOW = 1_800_000_000_000;

function signed(postId: number, addr: string, ts: number, k = key): BootAuth {
  const sig = k.sign(Array.from(new TextEncoder().encode(freeBootMessage(postId, addr, ts))));
  return { pubkey: k.toPublicKey().toString(), ts, signature: sig.toDER("hex") as string };
}

beforeEach(() => __resetBootAuthForTests());

describe("verifyBootAuth", () => {
  it("sign → verify round-trip derives the address from the verified pubkey", async () => {
    const r = await verifyBootAuth(5, address, signed(5, address, NOW), NOW);
    expect(r).toEqual({ ok: true, address });
  });

  it("missing auth (a pre-deploy tab) → missing", async () => {
    expect(await verifyBootAuth(5, address, undefined, NOW)).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  it("malformed auth → malformed", async () => {
    for (const bad of [
      "x",
      { pubkey, ts: "1", signature: "aa" },
      { pubkey, ts: NOW },
      { pubkey: "", ts: NOW, signature: "aa" },
      { pubkey, ts: 1.5, signature: "aa" },
    ]) {
      expect(await verifyBootAuth(5, address, bad, NOW)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("someone else's address with MY key → address_mismatch (can't spend another identity's grants)", async () => {
    // I sign a message naming the victim's address — the server derives MY
    // address from the pubkey, so the message it verifies names me, not them.
    const forged = signed(5, otherAddress, NOW);
    const r = await verifyBootAuth(5, otherAddress, forged, NOW);
    expect(r.ok).toBe(false);
  });

  it("a valid signature by me, claiming another boostedBy → address_mismatch", async () => {
    const r = await verifyBootAuth(5, otherAddress, signed(5, address, NOW), NOW);
    expect(r).toEqual({ ok: false, reason: "address_mismatch" });
  });

  it("wrong key (pubkey of the victim, signature by me) → bad_signature", async () => {
    const mine = signed(5, otherAddress, NOW);
    const r = await verifyBootAuth(
      5,
      otherAddress,
      { ...mine, pubkey: other.toPublicKey().toString() },
      NOW
    );
    expect(r).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("wrong post → bad_signature", async () => {
    const r = await verifyBootAuth(6, address, signed(5, address, NOW), NOW);
    expect(r).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("garbage signature → bad_signature", async () => {
    const r = await verifyBootAuth(5, address, { pubkey, ts: NOW, signature: "zz" }, NOW);
    expect(r).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("stale or future ts beyond ±5 min → stale; inside the window → ok", async () => {
    const old = NOW - BOOT_AUTH_WINDOW_MS - 1;
    const future = NOW + BOOT_AUTH_WINDOW_MS + 1;
    expect(await verifyBootAuth(5, address, signed(5, address, old), NOW)).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(await verifyBootAuth(5, address, signed(5, address, future), NOW)).toEqual({
      ok: false,
      reason: "stale",
    });
    const edge = NOW - BOOT_AUTH_WINDOW_MS;
    expect((await verifyBootAuth(5, address, signed(5, address, edge), NOW)).ok).toBe(true);
  });

  it("replay of an accepted authorization → replayed (even re-encoded)", async () => {
    const a = signed(5, address, NOW);
    expect((await verifyBootAuth(5, address, a, NOW)).ok).toBe(true);
    expect(await verifyBootAuth(5, address, a, NOW + 1000)).toEqual({
      ok: false,
      reason: "replayed",
    });
    // A fresh signature over the SAME message (different nonce → different DER)
    // is still the same authorization.
    const again = signed(5, address, NOW);
    expect(await verifyBootAuth(5, address, again, NOW + 2000)).toEqual({
      ok: false,
      reason: "replayed",
    });
  });

  it("a failed attempt does not consume the authorization", async () => {
    const a = signed(5, address, NOW);
    expect((await verifyBootAuth(5, otherAddress, a, NOW)).ok).toBe(false);
    expect((await verifyBootAuth(5, address, a, NOW)).ok).toBe(true);
  });

  it("a new ts is a new authorization", async () => {
    expect((await verifyBootAuth(5, address, signed(5, address, NOW), NOW)).ok).toBe(true);
    expect((await verifyBootAuth(5, address, signed(5, address, NOW + 1), NOW)).ok).toBe(true);
  });
});
