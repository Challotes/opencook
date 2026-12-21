import { beforeEach, describe, expect, it, vi } from "vitest";

const { broadcastTx } = vi.hoisted(() => ({ broadcastTx: vi.fn() }));
vi.mock("./broadcast", () => ({ broadcastTx }));

import { activeProvider, arcProvider } from "./broadcast-provider";
import { sendOnce } from "./send-flow";

const TX = {} as never;

beforeEach(() => broadcastTx.mockReset());

describe("activeProvider (step 2: ARC only)", () => {
  it("is ARC for every kind and for no kind", () => {
    for (const k of [undefined, "boot", "consolidation", "free_boot", "post_log"] as const) {
      expect(activeProvider(k)).toBe(arcProvider);
    }
    expect(arcProvider.name).toBe("arc");
  });
});

describe("arcProvider", () => {
  it("classifies through the raw seam and always sets `answered`", async () => {
    broadcastTx.mockResolvedValueOnce({ status: "success", txid: "", message: "SEEN_ON_NETWORK" });
    expect(await arcProvider.send(TX, {})).toMatchObject({ outcome: "live", answered: true });
    broadcastTx.mockResolvedValueOnce({ status: "error", code: "500", description: "boom" });
    expect(await arcProvider.send(TX, {})).toMatchObject({
      outcome: "indeterminate",
      answered: false,
    });
    broadcastTx.mockResolvedValueOnce({ status: "error", code: "460", description: "no EF" });
    expect(await arcProvider.send(TX, {})).toMatchObject({
      outcome: "indeterminate",
      answered: true,
    });
  });

  it("may throw; sendOnce turns that (and a timeout) into indeterminate, never a throw", async () => {
    broadcastTx.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(arcProvider.send(TX, {})).rejects.toThrow("fetch failed");
    broadcastTx.mockRejectedValueOnce(new Error("fetch failed"));
    expect(await sendOnce(TX)).toMatchObject({ outcome: "indeterminate", answered: false });
    broadcastTx.mockImplementationOnce(() => new Promise(() => {}));
    expect(await sendOnce(TX, { timeoutMs: 5, kind: "post_log" })).toMatchObject({
      outcome: "indeterminate",
      answered: false,
      description: "broadcast timed out",
    });
  });
});
