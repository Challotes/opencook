/**
 * Production loads stateful server modules TWICE per process (the server-action
 * runtime and the route-handler runtime). These tests load each module twice
 * (vi.resetModules = a second copy) and check the state is ONE per process.
 */

import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_PATH = ":memory:"; // never touch a real DB file
});

describe("process-wide server state survives a second module copy", () => {
  it("daily spend: a spend recorded by one copy is enforced by the other", async () => {
    const a = await import("./server-spend-budget");
    const before = a.dailySpendStatus().spentSats;
    vi.resetModules();
    const b = await import("./server-spend-budget");
    expect(b).not.toBe(a);
    b.recordDailySpend(1234);
    expect(a.dailySpendStatus().spentSats - before).toBe(1234);
    const limit = a.dailySpendStatus().limitSats;
    expect(a.hasDailyBudget(limit)).toBe(false); // the other copy's spend counts
  });

  it("retap guard: marked in one copy, cleared from the other", async () => {
    const a = await import("./boost-retap-guard");
    a.markBoostConfirming("1Booster", 7);
    vi.resetModules();
    const b = await import("./boost-retap-guard");
    expect(b.isBoostConfirming("1Booster", 7)).toBe(true);
    b.clearBoostConfirming("1Booster", 7);
    expect(a.isBoostConfirming("1Booster", 7)).toBe(false);
  });

  it("wallet mutex: one copy's holder blocks the other copy", async () => {
    const a = await import("@/services/bsv/wallet");
    vi.resetModules();
    const b = await import("@/services/bsv/wallet");
    const order: string[] = [];
    let releaseA: () => void = () => {};
    const held = a.withWalletMutex(
      () =>
        new Promise<void>((r) => {
          order.push("a-start");
          releaseA = () => {
            order.push("a-end");
            r();
          };
        })
    );
    const waiting = b.withWalletMutex(async () => {
      order.push("b");
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["a-start"]); // b waits on a's mutex
    releaseA();
    await Promise.all([held, waiting]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
  });
});
