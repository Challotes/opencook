import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetRetapGuardForTests,
  __retapGuardSizeForTests,
  isBoostConfirming,
  markBoostConfirming,
  RETAP_GUARD_MAX_ENTRIES,
  RETAP_GUARD_TTL_MS,
} from "./boost-retap-guard";

describe("boost retap guard", () => {
  beforeEach(() => __resetRetapGuardForTests());

  it("is live after marking, for the same booster + post only", () => {
    markBoostConfirming("1Booster", 7, 1_000);
    expect(isBoostConfirming("1Booster", 7, 1_001)).toBe(true);
    expect(isBoostConfirming("1Booster", 8, 1_001)).toBe(false);
    expect(isBoostConfirming("1Other", 7, 1_001)).toBe(false);
  });

  it("expires after the TTL", () => {
    markBoostConfirming("1Booster", 7, 0);
    expect(isBoostConfirming("1Booster", 7, RETAP_GUARD_TTL_MS - 1)).toBe(true);
    expect(isBoostConfirming("1Booster", 7, RETAP_GUARD_TTL_MS)).toBe(false);
  });

  it("prunes expired entries on write", () => {
    markBoostConfirming("1A", 1, 0);
    markBoostConfirming("1B", 2, RETAP_GUARD_TTL_MS + 1);
    expect(__retapGuardSizeForTests()).toBe(1);
  });

  it("is bounded: the oldest live entry is evicted when full", () => {
    for (let i = 0; i < RETAP_GUARD_MAX_ENTRIES; i++) markBoostConfirming("1A", i + 1, 10);
    markBoostConfirming("1A", RETAP_GUARD_MAX_ENTRIES + 1, 11);
    expect(__retapGuardSizeForTests()).toBe(RETAP_GUARD_MAX_ENTRIES);
    expect(isBoostConfirming("1A", 1, 12)).toBe(false);
    expect(isBoostConfirming("1A", 2, 12)).toBe(true);
    expect(isBoostConfirming("1A", RETAP_GUARD_MAX_ENTRIES + 1, 12)).toBe(true);
  });
});
