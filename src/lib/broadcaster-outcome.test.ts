import { describe, expect, it } from "vitest";
import { classifyBroadcasterAnswer } from "./broadcaster-outcome";

const TX = "05d0c5ec15fecd82afd8261416af5792db19206da1114bb3882b7aa385276a37";
const OTHER = "ab".repeat(32);
/** Real txids from the captures (all public, already-mined or invalid). */
const TX_0C53 = "0c535c458a0f999741212240d09530096a37ea2022c77b81c7d3ab10cc081ab1";
const TX_8582 = "8582bc76e5859a97fa30f38da90a6c5f134c7ab0ff0960008ccc68de9c80a8f4";
const TX_BAD = "99673c56628c67ab14d77493a3a92120ab98c11418bc8eb59bab85ce61fd19e5";
const ans = (httpStatus: number, body: unknown) => ({ httpStatus, body });

/**
 * CAPTURED: real answers from arcade.gorillapool.io and
 * arcade-us-1.bsvblockchain.tech, 2026-12-21, using already-mined public
 * OpenCook post txs (no money can move). rawTx fields dropped.
 */
const CAPTURED = {
  postReceived: ans(202, { txid: TX, status: 202, txStatus: "RECEIVED" }),
  // Second POST of 0c535c… to the BSV Association host.
  repostAccepted: ans(202, { txid: TX_0C53, status: 202, txStatus: "ACCEPTED_BY_NETWORK" }),
  getAccepted: ans(200, {
    txid: TX,
    txStatus: "ACCEPTED_BY_NETWORK",
    timestamp: "2026-12-21T22:11:26.190706Z",
    merkleRegisteredAt: "2026-12-21T22:11:26.190071Z",
  }),
  // Manual GET of 8582bc76… (after a plain-hex POST, then EF) — the numeric
  // status 460 is left over from that earlier plain-hex attempt.
  getSeenMultiple: ans(200, {
    txid: TX_8582,
    txStatus: "SEEN_MULTIPLE_NODES",
    status: 460,
    timestamp: "2026-12-21T19:22:22.456387Z",
  }),
  // Same leftover, captured in results.json for 0c535c….
  getAcceptedStale460: ans(200, {
    txid: TX_0C53,
    txStatus: "ACCEPTED_BY_NETWORK",
    status: 460,
    timestamp: "2026-12-21T19:21:43.393244Z",
  }),
  getNotFound: ans(404, { error: "transaction not found" }),
  postPlainHex: ans(400, {
    detail: "Missing input scripts: Transaction could not be transformed to extended format",
    error: "transaction failed validation",
    reason:
      "transaction could not be transformed to extended format: missing input source data: input 0",
    status: 460,
    title: "Not extended format",
    txid: TX,
    type: "https://bitcoin-sv.github.io/arc/#/errors?id=_460",
  }),
  postBadSignature: ans(400, {
    detail: "Transaction unlocking scripts are invalid",
    error: "transaction failed validation",
    reason:
      "TX_INVALID (31): GoBDK fail to ValidateTransaction -> TX_INVALID (31): Signature must be zero for failed CHECK(MULTI)SIG operation",
    status: 461,
    title: "Malformed transaction",
    txid: TX_BAD,
  }),
  getRejected461: ans(200, {
    txid: TX_BAD,
    txStatus: "REJECTED",
    status: 461,
    timestamp: "2026-12-21T22:11:33.067018Z",
    extraInfo:
      "TX_INVALID (31): GoBDK fail to ValidateTransaction -> TX_INVALID (31): Signature must be zero for failed CHECK(MULTI)SIG operation",
  }),
};

describe("classifyBroadcasterAnswer: captured answers", () => {
  it("POST 202 RECEIVED is provisional: never paid, never releasable", () => {
    expect(classifyBroadcasterAnswer(CAPTURED.postReceived)).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
  });

  it("accepted states are live (POST echo and GET)", () => {
    for (const a of [CAPTURED.repostAccepted, CAPTURED.getAccepted]) {
      expect(classifyBroadcasterAnswer(a)).toMatchObject({ outcome: "live", answered: true });
    }
  });

  it("a leftover numeric status (460) next to a good txStatus is ignored", () => {
    expect(classifyBroadcasterAnswer(CAPTURED.getSeenMultiple)).toMatchObject({
      outcome: "live",
      answered: true,
      code: "SEEN_MULTIPLE_NODES",
    });
    expect(classifyBroadcasterAnswer(CAPTURED.getAcceptedStale460)).toMatchObject({
      outcome: "live",
      code: "ACCEPTED_BY_NETWORK",
    });
  });

  it("404 = this host never saw it: never a verdict", () => {
    expect(classifyBroadcasterAnswer(CAPTURED.getNotFound)).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
  });

  it("plain hex (400 / 460) is not counted as an answer until every send is EF", () => {
    expect(classifyBroadcasterAnswer(CAPTURED.postPlainHex)).toMatchObject({
      outcome: "indeterminate",
      answered: false,
      code: "460",
    });
  });

  it("an invalid signature is a byte-intrinsic rejection, on POST and on GET", () => {
    for (const a of [CAPTURED.postBadSignature, CAPTURED.getRejected461]) {
      expect(classifyBroadcasterAnswer(a)).toMatchObject({
        outcome: "rejected",
        answered: true,
        byteIntrinsic: true,
        code: "461",
      });
    }
  });
});

/** FROM SPEC/SOURCE (Broadcaster v0.22 OpenAPI + propagator.go), not captured live. */
describe("classifyBroadcasterAnswer: from the Broadcaster's spec and source", () => {
  const get = (body: Record<string, unknown>) => ans(200, { txid: TX, ...body });

  it("every provisional status → indeterminate, not answered", () => {
    for (const s of ["RECEIVED", "SENT_TO_NETWORK", "UNKNOWN", "STUMP_PROCESSING"]) {
      expect(classifyBroadcasterAnswer(get({ txStatus: s }))).toMatchObject({
        outcome: "indeterminate",
        answered: false,
      });
    }
  });

  it("every accepted status → live (incl. MINED, IMMUTABLE, lowercase)", () => {
    for (const s of ["SEEN_ON_NETWORK", "MINED", "IMMUTABLE", "accepted_by_network"]) {
      expect(classifyBroadcasterAnswer(get({ txStatus: s }))).toMatchObject({ outcome: "live" });
    }
  });

  it("PENDING_RETRY → held but NOT answered: never released while it is re-trying", () => {
    expect(
      classifyBroadcasterAnswer(get({ txStatus: "PENDING_RETRY", retryCount: 12 }))
    ).toMatchObject({ outcome: "held", answered: false });
  });

  it("re-tries ran out ('no network verdict') → indeterminate but answered (24h may free it)", () => {
    expect(
      classifyBroadcasterAnswer(
        get({ txStatus: "REJECTED", extraInfo: "no network verdict after 288 attempts" })
      )
    ).toMatchObject({ outcome: "indeterminate", answered: true });
    // Even if a stale code is still on the row.
    expect(
      classifyBroadcasterAnswer(
        get({
          txStatus: "REJECTED",
          status: 466,
          extraInfo: "No network verdict after 288 attempts",
        })
      )
    ).toMatchObject({ outcome: "indeterminate", answered: true });
  });

  it("REJECTED that is not about our bytes stays unanswered: 476, 460, parent rejected", () => {
    const cases = [
      { txStatus: "REJECTED", status: 476, extraInfo: "TX_LOCK_TIME" },
      { txStatus: "REJECTED", status: 460 },
      { txStatus: "REJECTED", extraInfo: "parent rejected (ancestor ab12…)" },
    ];
    for (const c of cases) {
      expect(classifyBroadcasterAnswer(get(c))).toMatchObject({
        outcome: "indeterminate",
        answered: false,
      });
    }
  });

  it("REJECTED 466 → conflict, with or without competingTxs", () => {
    expect(
      classifyBroadcasterAnswer(
        get({ txStatus: "REJECTED", status: 466, competingTxs: [OTHER, "not-a-txid"] })
      )
    ).toMatchObject({ outcome: "conflict", answered: true, competingTxs: [OTHER] });
    expect(
      classifyBroadcasterAnswer(get({ txStatus: "REJECTED", status: 466, extraInfo: "TX_LOCKED" }))
    ).toMatchObject({ outcome: "conflict", competingTxs: [] });
  });

  it("a stale 466 / competingTxs on an ACCEPTED row is ignored", () => {
    expect(
      classifyBroadcasterAnswer(
        get({ txStatus: "SEEN_ON_NETWORK", status: 466, competingTxs: [OTHER] })
      )
    ).toMatchObject({ outcome: "live", competingTxs: [] });
  });

  it("REJECTED intrinsic vs time/policy-dependent vs no code", () => {
    for (const s of [461, 463, 464]) {
      expect(classifyBroadcasterAnswer(get({ txStatus: "REJECTED", status: s }))).toMatchObject({
        outcome: "rejected",
        byteIntrinsic: true,
      });
    }
    for (const s of [465, 467, 471, 475]) {
      expect(classifyBroadcasterAnswer(get({ txStatus: "REJECTED", status: s }))).toMatchObject({
        outcome: "rejected",
        byteIntrinsic: false,
      });
    }
    expect(
      classifyBroadcasterAnswer(get({ txStatus: "REJECTED", extraInfo: "TX_INVALID" }))
    ).toMatchObject({ outcome: "rejected", byteIntrinsic: false, answered: true });
  });

  it("DOUBLE_SPEND_ATTEMPTED (in the enum, not emitted) → conflict", () => {
    expect(
      classifyBroadcasterAnswer(get({ txStatus: "DOUBLE_SPEND_ATTEMPTED", competingTxs: [OTHER] }))
    ).toMatchObject({ outcome: "conflict", competingTxs: [OTHER] });
  });

  it("POST 400 with no txStatus: its numeric code counts", () => {
    const post400 = (b: Record<string, unknown>) =>
      ans(400, { error: "transaction failed validation", txid: TX, ...b });
    expect(classifyBroadcasterAnswer(post400({ status: 465 }))).toMatchObject({
      outcome: "rejected",
      byteIntrinsic: false,
    });
    expect(classifyBroadcasterAnswer(post400({ status: 476 }))).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    expect(classifyBroadcasterAnswer(post400({}))).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    expect(classifyBroadcasterAnswer(ans(400, { error: "bad request body" }))).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
  });

  it("transport answers are never verdicts: 5xx, 503 backpressure, 429, 401", () => {
    for (const h of [500, 502, 503, 429, 401]) {
      expect(classifyBroadcasterAnswer(ans(h, { error: "x" }))).toMatchObject({
        outcome: "indeterminate",
        answered: false,
      });
    }
  });

  it("a txStatus only counts on a 2xx answer (a 4xx/3xx body claiming MINED is not live)", () => {
    expect(classifyBroadcasterAnswer(ans(409, { txid: TX, txStatus: "MINED" }))).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    expect(
      classifyBroadcasterAnswer(ans(400, { txid: TX, txStatus: "SEEN_ON_NETWORK" }))
    ).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
  });

  it("thrown, malformed input and unknown statuses → indeterminate, not answered; never throws", () => {
    for (const a of [
      new Error("fetch failed"),
      undefined,
      null,
      "text",
      {},
      ans(200, null),
      ans(200, { txStatus: "SOMETHING_NEW" }),
      ans(302, {}),
      { httpStatus: "abc", body: {} },
    ]) {
      expect(classifyBroadcasterAnswer(a)).toMatchObject({
        outcome: "indeterminate",
        answered: false,
      });
    }
  });
});
