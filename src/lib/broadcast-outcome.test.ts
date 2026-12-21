import { describe, expect, it } from "vitest";
import { classifyBroadcast, isNetworkAccepted, isReleasableRejection } from "./broadcast-outcome";

const TXID_A = "a".repeat(64);
const TXID_B = "b".repeat(64);
/** A real-looking txid that happens to contain "257" and "258" in its hex. */
const TXID_WITH_DIGITS = `00257258${"c".repeat(56)}`;

describe("classifyBroadcast — live", () => {
  it.each([
    "SEEN_ON_NETWORK",
    "ACCEPTED_BY_NETWORK",
    "MINED",
    "STORED",
    "ANNOUNCED_TO_NETWORK",
  ])("SDK success with %s → live", (txStatus) => {
    const c = classifyBroadcast({ status: "success", txid: TXID_A, message: `${txStatus} ` });
    expect(c.outcome).toBe("live");
    expect(isNetworkAccepted(c)).toBe(true);
  });

  it("success carrying competingTxs is still live (ARC accepted it)", () => {
    const c = classifyBroadcast({
      status: "success",
      txid: TXID_A,
      message: "SEEN_ON_NETWORK",
      competingTxs: [TXID_B],
    });
    expect(c.outcome).toBe("live");
  });
});

describe("classifyBroadcast — already_known", () => {
  it("structured code 257 → already_known", () => {
    expect(classifyBroadcast({ status: "error", code: "257", description: "x" }).outcome).toBe(
      "already_known"
    );
  });

  it("numeric code 257 → already_known", () => {
    expect(classifyBroadcast({ status: "error", code: 257 }).outcome).toBe("already_known");
  });

  it.each([
    "txn-already-known",
    "Transaction already known",
    "tx already in the mempool",
  ])("description %s → already_known", (description) => {
    expect(classifyBroadcast({ status: "error", code: "400", description }).outcome).toBe(
      "already_known"
    );
  });

  it("258 is NEVER already_known (it is a conflict)", () => {
    expect(
      classifyBroadcast({ status: "error", code: "258", description: "already known" }).outcome
    ).toBe("conflict");
  });

  it("'already known' text alongside 'conflict' → conflict, not already_known", () => {
    expect(
      classifyBroadcast({ status: "error", code: "500", description: "already known conflict" })
        .outcome
    ).toBe("conflict");
  });

  it("'257' inside a txid / description never counts (structured-code caution)", () => {
    const c = classifyBroadcast({
      status: "error",
      code: "500",
      txid: TXID_WITH_DIGITS,
      description: `failed ${TXID_WITH_DIGITS} at offset 257 fee 257`,
    });
    expect(c.outcome).toBe("indeterminate");
    expect(isNetworkAccepted(c)).toBe(false);
  });
});

describe("classifyBroadcast — held (orphan)", () => {
  it("SDK error with code SEEN_IN_ORPHAN_MEMPOOL → held", () => {
    expect(
      classifyBroadcast({
        status: "error",
        code: "SEEN_IN_ORPHAN_MEMPOOL",
        txid: TXID_A,
        description: "SEEN_IN_ORPHAN_MEMPOOL",
      }).outcome
    ).toBe("held");
  });

  it("ORPHAN only in txStatus (raw ARC body) → held", () => {
    expect(classifyBroadcast({ txStatus: "SEEN_IN_ORPHAN_MEMPOOL", txid: TXID_A }).outcome).toBe(
      "held"
    );
  });

  it("ORPHAN only in extraInfo → held", () => {
    expect(
      classifyBroadcast({ status: "error", code: "UNKNOWN", extraInfo: "parent in orphan pool" })
        .outcome
    ).toBe("held");
  });

  it("ORPHAN only in more.extraInfo / more.txStatus → held", () => {
    expect(
      classifyBroadcast({ status: "error", code: "500", more: { extraInfo: "ORPHAN" } }).outcome
    ).toBe("held");
    expect(
      classifyBroadcast({
        status: "error",
        code: "500",
        more: { txStatus: "SEEN_IN_ORPHAN_MEMPOOL" },
      }).outcome
    ).toBe("held");
  });

  it("held is checked BEFORE conflict", () => {
    expect(
      classifyBroadcast({
        status: "error",
        code: "DOUBLE_SPEND_ATTEMPTED",
        description: "DOUBLE_SPEND_ATTEMPTED orphan",
      }).outcome
    ).toBe("held");
  });
});

describe("classifyBroadcast — conflict", () => {
  it("DOUBLE_SPEND_ATTEMPTED carries competingTxs from more", () => {
    const c = classifyBroadcast({
      status: "error",
      code: "DOUBLE_SPEND_ATTEMPTED",
      txid: TXID_A,
      description: "DOUBLE_SPEND_ATTEMPTED",
      more: { competingTxs: [TXID_B, "not-a-txid"] },
    });
    expect(c.outcome).toBe("conflict");
    expect(c.competingTxs).toEqual([TXID_B]);
  });

  it("code 258 → conflict", () => {
    expect(classifyBroadcast({ status: "error", code: "258" }).outcome).toBe("conflict");
  });

  it("HTTP 466 'conflicting tx found' → conflict", () => {
    expect(
      classifyBroadcast({ status: "error", code: "466", description: "Conflicting tx found" })
        .outcome
    ).toBe("conflict");
  });

  it("'txn-mempool-conflict' text → conflict", () => {
    expect(
      classifyBroadcast({ status: "error", code: "400", description: "txn-mempool-conflict" })
        .outcome
    ).toBe("conflict");
  });
});

describe("classifyBroadcast — rejected", () => {
  it.each(["MALFORMED", "INVALID", "REJECTED"])("txStatus %s → rejected", (code) => {
    expect(classifyBroadcast({ status: "error", code, description: code }).outcome).toBe(
      "rejected"
    );
  });

  it("465 fee too low → rejected", () => {
    expect(
      classifyBroadcast({ status: "error", code: "465", description: "Fee too low" }).outcome
    ).toBe("rejected");
  });

  it.each([
    "461",
    "463",
    "464",
    "465",
    "467",
    "468",
    "469",
    "471",
    "472",
    "473",
    "474",
  ])("allow-listed ARC code %s → rejected", (code) => {
    expect(classifyBroadcast({ status: "error", code, description: "Unknown error" }).outcome).toBe(
      "rejected"
    );
  });

  it("allow-listed code in more.status (raw ARC body) → rejected", () => {
    expect(
      classifyBroadcast({ status: "error", code: "ERR", more: { status: 465, detail: "fee" } })
        .outcome
    ).toBe("rejected");
  });

  it.each(["REJECTED", "INVALID", "MALFORMED"])("description %s → rejected", (d) => {
    expect(classifyBroadcast({ status: "error", code: "ERR_X", description: d }).outcome).toBe(
      "rejected"
    );
  });
});

describe("classifyBroadcast — non-allow-listed 4xx are indeterminate (M3)", () => {
  it.each([
    "460",
    "400",
    "401",
    "403",
    "404",
    "408",
    "409",
    "413",
    "422",
    "425",
    "429",
  ])("4xx %s → indeterminate (never releases coins)", (code) => {
    const c = classifyBroadcast({ status: "error", code, description: "Unknown error" });
    expect(c.outcome).toBe("indeterminate");
    expect(isNetworkAccepted(c)).toBe(false);
  });

  it("460 'not extended format' (server plain-hex re-broadcast) → indeterminate", () => {
    expect(
      classifyBroadcast({
        status: "error",
        code: "460",
        description: "Transaction is not in extended format",
      }).outcome
    ).toBe("indeterminate");
  });

  it("462 inputs non-existent or spent → indeterminate, not conflict", () => {
    expect(
      classifyBroadcast({
        status: "error",
        code: "462",
        description: "Transaction is invalid because the inputs are non-existent or spent",
      }).outcome
    ).toBe("indeterminate");
  });
});

describe("classifyBroadcast — indeterminate", () => {
  it("thrown Error → indeterminate", () => {
    expect(classifyBroadcast(new Error("fetch failed")).outcome).toBe("indeterminate");
  });

  it("undefined / string → indeterminate", () => {
    expect(classifyBroadcast(undefined).outcome).toBe("indeterminate");
    expect(classifyBroadcast("boom").outcome).toBe("indeterminate");
  });

  it("SDK network-failure shape (code 500, thrown message) → indeterminate", () => {
    expect(
      classifyBroadcast({ status: "error", code: "500", description: "network timeout" }).outcome
    ).toBe("indeterminate");
  });

  it.each(["500", "502", "503", "504"])("5xx %s → indeterminate", (code) => {
    expect(classifyBroadcast({ status: "error", code, description: "x" }).outcome).toBe(
      "indeterminate"
    );
  });

  it("'missing inputs' is NOT a conflict or rejection", () => {
    expect(
      classifyBroadcast({ status: "error", code: "462", description: "Missing inputs" }).outcome
    ).toBe("indeterminate");
  });

  it("MINED_IN_STALE_BLOCK → indeterminate", () => {
    expect(classifyBroadcast({ status: "error", code: "MINED_IN_STALE_BLOCK" }).outcome).toBe(
      "indeterminate"
    );
  });

  it("unknown error shape → indeterminate", () => {
    expect(classifyBroadcast({ status: "error", code: "ERR_UNKNOWN" }).outcome).toBe(
      "indeterminate"
    );
  });
});

describe("rejection kind (H2) — byte-intrinsic vs time/policy-dependent", () => {
  it.each(["461", "463", "464"])("%s → rejected, byte-intrinsic", (code) => {
    const c = classifyBroadcast({ status: "error", code, description: "x" });
    expect(c.outcome).toBe("rejected");
    expect(c.byteIntrinsic).toBe(true);
    expect(isReleasableRejection(c, true)).toBe(true);
  });

  it.each(["MALFORMED", "INVALID"])("txStatus %s → byte-intrinsic", (txStatus) => {
    const c = classifyBroadcast({ status: "error", code: "ERR", txStatus });
    expect(c.outcome).toBe("rejected");
    expect(c.byteIntrinsic).toBe(true);
  });

  it.each([
    "465",
    "467",
    "468",
    "469",
    "471",
    "472",
    "473",
    "474",
  ])("%s → rejected, NOT byte-intrinsic: releasable only with no earlier non-answer", (code) => {
    const c = classifyBroadcast({ status: "error", code, description: "policy" });
    expect(c.outcome).toBe("rejected");
    expect(c.byteIntrinsic).toBe(false);
    expect(isReleasableRejection(c, false)).toBe(true);
    expect(isReleasableRejection(c, true)).toBe(false);
  });

  it("a bare REJECTED status is not byte-intrinsic (unknown reason → keep reserved)", () => {
    const c = classifyBroadcast({ status: "error", code: "REJECTED", description: "REJECTED" });
    expect(c.outcome).toBe("rejected");
    expect(c.byteIntrinsic).toBe(false);
  });

  it("an intrinsic status alongside a policy code is NOT byte-intrinsic", () => {
    const c = classifyBroadcast({ status: "error", code: "465", txStatus: "INVALID" });
    expect(c.outcome).toBe("rejected");
    expect(c.byteIntrinsic).toBe(false);
  });

  it("isReleasableRejection is false for any non-rejected outcome", () => {
    expect(isReleasableRejection(classifyBroadcast({ status: "success" }), false)).toBe(false);
  });
});

describe("`answered` flag (step 2): identical to networkAnswered's legacy ARC rule", () => {
  const legacy = (c: { outcome: string; code: string }) =>
    c.outcome !== "indeterminate" || c.code.trim() === "460" || c.code.trim() === "462";
  const cases: Array<[string, unknown, boolean]> = [
    ["live", { status: "success", txid: "", message: "SEEN_ON_NETWORK" }, true],
    ["already known 257", { status: "error", code: "257", description: "already known" }, true],
    ["held (orphan)", { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL" }, true],
    ["conflict 466", { status: "error", code: "466" }, true],
    ["rejected 461", { status: "error", code: "461", description: "bad" }, true],
    ["indeterminate 460", { status: "error", code: "460" }, true],
    ["indeterminate 462", { status: "error", code: "462" }, true],
    ["460 with spaces", { status: "error", code: " 460 " }, true],
    ["indeterminate 500", { status: "error", code: "500", description: "boom" }, false],
    ["indeterminate 404", { status: "error", code: "404" }, false],
    ["indeterminate 401", { status: "error", code: "401" }, false],
    [
      "460 only in more.status (not `code`)",
      { status: "error", code: "", more: { status: "460" } },
      false,
    ],
    ["460 only in the description", { status: "error", code: "", description: "460" }, false],
    [
      "empty code, 460 in txStatus (code falls back to txStatus)",
      { status: "error", code: "", txStatus: "460" },
      true,
    ],
    ["empty code, unknown txStatus", { status: "error", code: "", txStatus: "QUEUED" }, false],
    ["thrown", new Error("fetch failed"), false],
    ["undefined", undefined, false],
  ];
  for (const [name, input, expected] of cases) {
    it(`${name} → answered ${expected}`, () => {
      const c = classifyBroadcast(input);
      expect(c.answered).toBe(expected);
      expect(c.answered).toBe(legacy(c));
    });
  }
});
