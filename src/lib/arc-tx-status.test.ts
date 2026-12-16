import { describe, expect, it } from "vitest";
import { arcTxStatus, classifyBroadcast } from "./broadcast-outcome";

const TXID = "a".repeat(64);
const ok = (message: unknown) => ({ status: "success", txid: TXID, message });

describe("arcTxStatus", () => {
  it.each([
    "STORED",
    "SEEN_ON_NETWORK",
    "MINED",
    "ANNOUNCED_TO_NETWORK",
    "ACCEPTED_BY_NETWORK",
  ])("success %s → that status", (s) => {
    expect(arcTxStatus(ok(s))).toBe(s);
    expect(arcTxStatus(ok(`${s} `))).toBe(s);
  });

  it('"SEEN_ON_NETWORK undefined" (SDK with no extraInfo) → SEEN_ON_NETWORK', () => {
    expect(arcTxStatus(ok("SEEN_ON_NETWORK undefined"))).toBe("SEEN_ON_NETWORK");
    expect(arcTxStatus(ok("STORED some extra info"))).toBe("STORED");
    expect(arcTxStatus(ok("  MINED\tblock"))).toBe("MINED");
  });

  it("empty / missing / non-string message → null", () => {
    expect(arcTxStatus(ok(""))).toBeNull();
    expect(arcTxStatus(ok("   "))).toBeNull();
    expect(arcTxStatus(ok(undefined))).toBeNull();
    expect(arcTxStatus({ status: "success", txid: TXID })).toBeNull();
    expect(arcTxStatus(ok(42))).toBeNull();
  });

  it('lowercase or non-status tokens → null (incl. "undefined undefined")', () => {
    expect(arcTxStatus(ok("stored"))).toBeNull();
    expect(arcTxStatus(ok("Seen_On_Network"))).toBeNull();
    expect(arcTxStatus(ok("undefined undefined"))).toBeNull();
    expect(arcTxStatus(ok("SEEN-ON-NETWORK"))).toBeNull();
    expect(arcTxStatus(ok("_STORED"))).toBeNull();
    expect(arcTxStatus(ok("A".repeat(41)))).toBeNull();
  });

  it("non-success results → null", () => {
    expect(
      arcTxStatus({ status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL", description: "MINED x" })
    ).toBeNull();
    expect(arcTxStatus({ status: "error", code: "500", message: "STORED" })).toBeNull();
    expect(arcTxStatus({ message: "STORED" })).toBeNull();
    expect(arcTxStatus(new Error("STORED"))).toBeNull();
    expect(arcTxStatus(null)).toBeNull();
    expect(arcTxStatus(undefined)).toBeNull();
    expect(arcTxStatus("success")).toBeNull();
  });

  it("status match is case-insensitive like classifyBroadcast", () => {
    expect(arcTxStatus({ status: "SUCCESS", message: "STORED" })).toBe("STORED");
  });

  it("is observability only: classifyBroadcast still labels every success live", () => {
    for (const m of ["STORED undefined", "SEEN_ON_NETWORK", "", "stored"]) {
      expect(classifyBroadcast(ok(m)).outcome).toBe("live");
    }
  });
});
