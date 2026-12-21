/**
 * Shared send rules (send-flow.ts, Batch C step C0). The browser scenario
 * tests (client-boot.ledger.test.ts) cover the browser wiring; these pin the
 * hooks — in particular H1: BOTH places an entry becomes network-accepted use
 * `needsRecord`, so a server free boost revived by a conflict is recorded,
 * never silently confirmed.
 */

import { describe, expect, it, vi } from "vitest";
import type { ClassifiedBroadcast } from "@/lib/broadcast-outcome";
import { applyOutcome, networkAnswered, sendOnce } from "./send-flow";
import { memoryStorage, type SendEntry, SendLedger } from "./send-ledger";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

const T0 = 1_700_000_000_000;

function hex(c: string): string {
  return c.repeat(64);
}

function entry(txid: string, over: Partial<SendEntry> = {}): SendEntry {
  return {
    txid,
    rawTx: "00",
    address: "1Server",
    inputs: [{ txid: hex("f"), vout: 0 }],
    kind: "free_boot",
    postId: 7,
    actor: "1Booster",
    createdAt: T0,
    lastSentAt: T0,
    state: "pending",
    ...over,
  };
}

function ledgerWith(...entries: SendEntry[]): SendLedger {
  const l = new SendLedger(memoryStorage(), () => T0);
  for (const e of entries) l.add(e);
  return l;
}

const c = (outcome: ClassifiedBroadcast["outcome"], extra: Partial<ClassifiedBroadcast> = {}) =>
  ({ outcome, competingTxs: [], code: "", description: "", ...extra }) as ClassifiedBroadcast;

const SERVER = { needsRecord: () => true };
const BROWSER = { needsRecord: (e: SendEntry) => e.kind === "boot" };

describe("applyOutcome — needsRecord at BOTH accept points (H1)", () => {
  for (const prior of ["held", "released", "pending", "rejected"] as const) {
    it(`a ${prior} server free boost revived by a conflict → live (to be recorded), not confirmed`, () => {
      const old = entry(hex("a"), { state: prior });
      const dup = entry(hex("b"), { inputs: [{ txid: hex("f"), vout: 0 }] });
      const l = ledgerWith(old, dup);
      const r = applyOutcome(l, dup, c("conflict", { competingTxs: [hex("a")] }), SERVER);
      expect(r).toEqual({ kind: "pending", txid: hex("a") });
      expect(l.get(hex("a"))?.state).toBe("live");
      expect(l.get(hex("b"))?.state).toBe("rejected");
    });
  }

  it("a revived post_log is also live (the server records posts too)", () => {
    const old = entry(hex("a"), { state: "held", kind: "post_log", actor: undefined });
    const dup = entry(hex("b"), { kind: "post_log", actor: undefined });
    const l = ledgerWith(old, dup);
    applyOutcome(l, dup, c("conflict", { competingTxs: [hex("a")] }), SERVER);
    expect(l.get(hex("a"))?.state).toBe("live");
  });

  it("browser hook: a revived consolidation → confirmed, a revived boot → live", () => {
    const cons = entry(hex("a"), { state: "held", kind: "consolidation" });
    const boot = entry(hex("c"), {
      state: "held",
      kind: "boot",
      inputs: [{ txid: hex("e"), vout: 1 }],
    });
    const dup = entry(hex("b"), { kind: "boot" });
    const l = ledgerWith(cons, boot, dup);
    applyOutcome(l, dup, c("conflict", { competingTxs: [hex("a"), hex("c")] }), BROWSER);
    expect(l.get(hex("a"))?.state).toBe("confirmed");
    expect(l.get(hex("c"))?.state).toBe("live");
  });

  it("own live answer: server kinds → live; browser consolidation → confirmed", () => {
    const l = ledgerWith(entry(hex("a")), entry(hex("b"), { kind: "consolidation", inputs: [] }));
    applyOutcome(l, entry(hex("a")), c("live"), SERVER);
    applyOutcome(l, entry(hex("b"), { kind: "consolidation", inputs: [] }), c("live"), BROWSER);
    expect(l.get(hex("a"))?.state).toBe("live");
    expect(l.get(hex("b"))?.state).toBe("confirmed");
  });

  it("onAccepted runs for a live answer only", () => {
    const onAccepted = vi.fn();
    const l = ledgerWith(entry(hex("a")), entry(hex("b"), { inputs: [] }));
    applyOutcome(l, entry(hex("a")), c("already_known"), { ...SERVER, onAccepted });
    applyOutcome(l, entry(hex("b"), { inputs: [] }), c("held"), { ...SERVER, onAccepted });
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onAccepted.mock.calls[0][0].txid).toBe(hex("a"));
  });
});

describe("applyOutcome — no backwards state moves (audit F2)", () => {
  for (const hooks of [SERVER, BROWSER]) {
    const kind = hooks === SERVER ? "free_boot" : "boot";
    it(`${kind}: confirmed + a stale indeterminate answer → stays confirmed`, () => {
      const l = ledgerWith(entry(hex("a"), { kind, state: "confirmed" }));
      const r = applyOutcome(l, entry(hex("a"), { kind }), c("indeterminate"), hooks);
      expect(r).toEqual({ kind: "live" });
      expect(l.get(hex("a"))?.state).toBe("confirmed");
    });

    it(`${kind}: confirmed + a stale 461 → stays confirmed, inputs still reserved`, () => {
      const l = ledgerWith(entry(hex("a"), { kind, state: "confirmed" }));
      applyOutcome(
        l,
        entry(hex("a"), { kind }),
        c("rejected", { code: "461", byteIntrinsic: true }),
        hooks
      );
      expect(l.get(hex("a"))?.state).toBe("confirmed");
      expect(l.reservedOutpoints().has(`${hex("f")}:0`)).toBe(true);
    });

    it(`${kind}: confirmed + a stale live answer → not demoted to live (no re-record)`, () => {
      const l = ledgerWith(entry(hex("a"), { kind, state: "confirmed" }));
      applyOutcome(l, entry(hex("a"), { kind }), c("live"), hooks);
      expect(l.get(hex("a"))?.state).toBe("confirmed");
    });
  }

  it("live + a stale foreign conflict → stays live, inputs not flagged", () => {
    const l = ledgerWith(entry(hex("a"), { state: "live" }));
    applyOutcome(l, entry(hex("a")), c("conflict", { competingTxs: [hex("9")] }), SERVER);
    const e = l.get(hex("a"));
    expect(e?.state).toBe("live");
    expect(e?.keepInputsReserved).toBeUndefined();
  });
});

describe("sendOnce / networkAnswered", () => {
  it("a broadcast slower than timeoutMs → indeterminate, not an answer", async () => {
    broadcastTx.mockImplementationOnce(() => new Promise(() => {}));
    const r = await sendOnce({} as never, { timeoutMs: 5 });
    expect(r.outcome).toBe("indeterminate");
    expect(networkAnswered(r)).toBe(false);
  });

  it("a thrown broadcast → indeterminate", async () => {
    broadcastTx.mockRejectedValueOnce(new Error("fetch failed"));
    const r = await sendOnce({} as never);
    expect(r.outcome).toBe("indeterminate");
  });
});

describe("networkAnswered uses the provider's `answered` flag when present", () => {
  it("flag wins over the legacy code rule; absent flag falls back to it", () => {
    const base = { competingTxs: [], description: "" };
    expect(
      networkAnswered({ ...base, outcome: "indeterminate", code: "460", answered: false })
    ).toBe(false);
    expect(
      networkAnswered({ ...base, outcome: "indeterminate", code: "500", answered: true })
    ).toBe(true);
    expect(networkAnswered({ ...base, outcome: "indeterminate", code: "460" })).toBe(true);
    expect(networkAnswered({ ...base, outcome: "indeterminate", code: "500" })).toBe(false);
    expect(networkAnswered({ ...base, outcome: "live", code: "" })).toBe(true);
  });
});
