import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import {
  __resetProviderSelectionForTests,
  activeProvider,
  arcProvider,
  type BroadcastProvider,
  setProviderSelection,
} from "./broadcast-provider";
import { broadcasterProvider } from "./broadcaster-provider";
import {
  applyServerBroadcastConfig,
  parseBroadcasterKinds,
  serverBroadcastConfig,
} from "./server-broadcast-config";

beforeEach(() => {
  __resetProviderSelectionForTests();
  delete process.env.BSV_BROADCASTER_KINDS;
});
afterEach(() => {
  __resetProviderSelectionForTests();
  delete process.env.BSV_BROADCASTER_KINDS;
});

describe("parseBroadcasterKinds", () => {
  it("unset / empty / whitespace → nothing", () => {
    for (const raw of [undefined, "", "  ", " , ,"]) {
      expect(parseBroadcasterKinds(raw)).toEqual({ kinds: [], invalid: [] });
    }
  });

  it("accepts only post_log and free_boot (case and spaces tolerated, no duplicates)", () => {
    expect(parseBroadcasterKinds(" Post_Log , free_boot,post_log")).toEqual({
      kinds: ["post_log", "free_boot"],
      invalid: [],
    });
  });

  it("refuses browser kinds and typos; reports at most 4, sanitized", () => {
    expect(parseBroadcasterKinds("boot,consolidation,xyz,bad token!,a,b")).toEqual({
      kinds: [],
      invalid: ["boot", "consolidation", "xyz", "<invalid>"],
    });
    expect(parseBroadcasterKinds(`${"x".repeat(40)}`).invalid).toEqual(["<invalid>"]);
  });
});

describe("activeProvider + the selection", () => {
  it("default: ARC for every kind and for no kind", () => {
    for (const k of [undefined, "post_log", "free_boot", "boot", "consolidation"] as const) {
      expect(activeProvider(k)).toBe(arcProvider);
    }
  });

  it("env unset → applying selects nothing", () => {
    expect(applyServerBroadcastConfig()).toEqual({ kinds: [], invalid: [] });
    expect(activeProvider("post_log")).toBe(arcProvider);
  });

  it("env post_log → only post_log moves", () => {
    process.env.BSV_BROADCASTER_KINDS = "post_log";
    applyServerBroadcastConfig();
    expect(activeProvider("post_log")).toBe(broadcasterProvider);
    expect(activeProvider("free_boot")).toBe(arcProvider);
    expect(activeProvider("boot")).toBe(arcProvider);
    expect(activeProvider(undefined)).toBe(arcProvider);
  });

  it("browser kinds can NEVER move, even if someone sets them directly", () => {
    const fake: BroadcastProvider = { name: "broadcaster", send: vi.fn() };
    setProviderSelection(fake, ["boot", "consolidation", "free_boot"]);
    expect(activeProvider("boot")).toBe(arcProvider);
    expect(activeProvider("consolidation")).toBe(arcProvider);
    expect(activeProvider("free_boot")).toBe(fake);
  });

  it("idempotent, and clearing the env puts everything back on ARC", () => {
    process.env.BSV_BROADCASTER_KINDS = "post_log,free_boot";
    applyServerBroadcastConfig();
    applyServerBroadcastConfig();
    expect(activeProvider("free_boot")).toBe(broadcasterProvider);
    delete process.env.BSV_BROADCASTER_KINDS;
    applyServerBroadcastConfig();
    expect(activeProvider("free_boot")).toBe(arcProvider);
    expect(activeProvider("post_log")).toBe(arcProvider);
  });

  it("serverBroadcastConfig has no side effects", () => {
    process.env.BSV_BROADCASTER_KINDS = "post_log";
    expect(serverBroadcastConfig().kinds).toEqual(["post_log"]);
    expect(activeProvider("post_log")).toBe(arcProvider);
  });
});

describe("which provider answered", () => {
  it("ARC answers carry provider 'arc'", async () => {
    broadcastTx.mockResolvedValueOnce({ status: "success", txid: "", message: "SEEN_ON_NETWORK" });
    expect(await arcProvider.send({} as never, {})).toMatchObject({ provider: "arc" });
  });
});
