import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetArcStatusForTests,
  arcStatusSnapshot,
  RECENT_MAX,
  recordArcClassified,
  recordArcResult,
} from "./arc-status-stats";
import { classifyBroadcast } from "./broadcast-outcome";

const TXID = "f".repeat(64);
const ok = (message: string) => ({ status: "success", txid: TXID, message });

let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  __resetArcStatusForTests();
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
});

describe("arc-status-stats", () => {
  it("starts empty with a numeric since", () => {
    const s = arcStatusSnapshot();
    expect(typeof s.since).toBe("number");
    expect(s.bySource).toEqual({ server_send: {}, boot_confirm: {} });
    expect(s.recent).toEqual([]);
  });

  it("counts successes by status and source; UNKNOWN for no parseable token", () => {
    recordArcResult("boot_confirm", ok("SEEN_ON_NETWORK undefined"));
    recordArcResult("boot_confirm", ok("SEEN_ON_NETWORK"));
    recordArcResult("boot_confirm", ok("undefined undefined"));
    recordArcResult("server_send", ok("STORED undefined"), "first");
    const s = arcStatusSnapshot();
    expect(s.bySource.boot_confirm).toEqual({ SEEN_ON_NETWORK: 2, UNKNOWN: 1 });
    expect(s.bySource.server_send).toEqual({ STORED: 1 });
    expect(s.serverSendByAttempt.first).toEqual({ STORED: 1 });
  });

  it("ignores non-success results, errors and junk", () => {
    recordArcResult("boot_confirm", { status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL" });
    recordArcResult("boot_confirm", { status: "error", code: "500", description: "x" });
    recordArcResult("boot_confirm", new Error("boom"));
    recordArcResult("boot_confirm", null);
    recordArcResult("boot_confirm", undefined);
    recordArcResult("boot_confirm", "success");
    expect(arcStatusSnapshot().bySource.boot_confirm).toEqual({});
    expect(arcStatusSnapshot().recent).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("classified: only `live` is counted, status read from the SDK message", () => {
    recordArcClassified("server_send", classifyBroadcast(ok("MINED undefined")), "resolver_resend");
    recordArcClassified(
      "server_send",
      classifyBroadcast({ status: "error", code: "SEEN_IN_ORPHAN_MEMPOOL", description: "o" }),
      "first"
    );
    recordArcClassified(
      "server_send",
      classifyBroadcast({ status: "error", code: "257", description: "already known" }),
      "first"
    );
    recordArcClassified("server_send", classifyBroadcast(new Error("timeout")), "first");
    const s = arcStatusSnapshot();
    expect(s.bySource.server_send).toEqual({ MINED: 1 });
    expect(s.serverSendByAttempt.resolver_resend).toEqual({ MINED: 1 });
    expect(s.serverSendByAttempt.first).toEqual({});
  });

  it("splits server_send by attempt kind", () => {
    recordArcResult("server_send", ok("SEEN_ON_NETWORK"), "first");
    recordArcResult("server_send", ok("STORED"), "inplace_resend");
    recordArcResult("server_send", ok("STORED"), "resolver_resend");
    const s = arcStatusSnapshot();
    expect(s.bySource.server_send).toEqual({ SEEN_ON_NETWORK: 1, STORED: 2 });
    expect(s.serverSendByAttempt).toEqual({
      first: { SEEN_ON_NETWORK: 1 },
      inplace_resend: { STORED: 1 },
      resolver_resend: { STORED: 1 },
    });
  });

  it(`keeps only the last ${RECENT_MAX} observations, oldest first, with no txid`, () => {
    for (let i = 0; i < RECENT_MAX + 5; i++) {
      recordArcResult("boot_confirm", ok(i < 5 ? "STORED" : "MINED"));
    }
    const s = arcStatusSnapshot();
    expect(s.recent).toHaveLength(RECENT_MAX);
    expect(s.recent.every((o) => o.status === "MINED")).toBe(true);
    expect(s.bySource.boot_confirm).toEqual({ STORED: 5, MINED: RECENT_MAX });
    for (const o of s.recent) {
      expect(Object.keys(o).sort()).toEqual(["source", "status", "ts"]);
    }
    expect(JSON.stringify(s)).not.toContain(TXID);
  });

  it("logs one compact line per success, no txid", () => {
    recordArcResult("server_send", ok("SEEN_ON_NETWORK extra"), "first");
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe("OpenCook ARC status: server_send SEEN_ON_NETWORK (first)");
    recordArcResult("boot_confirm", ok("STORED"));
    expect(log.mock.calls[1][0]).toBe("OpenCook ARC status: boot_confirm STORED");
  });

  it("never throws, even if logging throws", () => {
    log.mockImplementation(() => {
      throw new Error("log broke");
    });
    expect(() => recordArcResult("boot_confirm", ok("STORED"))).not.toThrow();
    expect(() =>
      recordArcClassified("server_send", classifyBroadcast(ok("STORED")), "first")
    ).not.toThrow();
    expect(() => recordArcClassified("server_send", undefined as never, "first")).not.toThrow();
  });

  it("snapshot is a copy (later records don't mutate a cached snapshot)", () => {
    recordArcResult("boot_confirm", ok("STORED"));
    const snap = arcStatusSnapshot();
    recordArcResult("boot_confirm", ok("STORED"));
    expect(snap.bySource.boot_confirm).toEqual({ STORED: 1 });
    expect(snap.recent).toHaveLength(1);
  });

  it("is process-wide (globalThis), so a second module copy sees the same counts", async () => {
    recordArcResult("boot_confirm", ok("MINED"));
    vi.resetModules();
    const again = await import("./arc-status-stats");
    expect(again.arcStatusSnapshot().bySource.boot_confirm).toEqual({ MINED: 1 });
  });

  it("bounds distinct status keys (overflow → OTHER)", () => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (let i = 0; i < 40; i++) {
      recordArcResult("boot_confirm", ok(`S_${letters[i % 26]}${letters[Math.floor(i / 26)]}`));
    }
    const keys = Object.keys(arcStatusSnapshot().bySource.boot_confirm);
    expect(keys.length).toBeLessThanOrEqual(33);
    expect(keys).toContain("OTHER");
  });
});
