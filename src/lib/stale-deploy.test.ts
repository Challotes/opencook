import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BEFORE_RELOAD_EVENT,
  isLikelySkewError,
  isNewVersionAvailable,
  refreshForNewVersion,
  reloadForNewVersion,
  saveSkewDraft,
  takeSkewDraft,
} from "./stale-deploy";

function stubBrowser() {
  const store = new Map<string, string>();
  const reload = vi.fn();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal("window", { location: { reload } });
  return { reload };
}

describe("isLikelySkewError", () => {
  it("matches what Next 16 throws for a stale server action", () => {
    const e = new Error(
      'Server Action "abc123" was not found on the server. \nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action'
    );
    e.name = "UnrecognizedActionError";
    expect(isLikelySkewError(e)).toBe(true);
    expect(isLikelySkewError({ message: 'Server Action "x" was not found on the server.' })).toBe(
      true
    );
  });
  it("keeps the original error.tsx patterns", () => {
    for (const m of [
      "Failed to find Server Action",
      "Loading chunk 12 failed",
      "Failed to fetch dynamically imported module",
    ]) {
      expect(isLikelySkewError(new Error(m))).toBe(true);
    }
    const c = new Error("x");
    c.name = "ChunkLoadError";
    expect(isLikelySkewError(c)).toBe(true);
  });
  it("rejects ordinary and non-error values", () => {
    expect(isLikelySkewError(new Error("Network request failed"))).toBe(false);
    expect(isLikelySkewError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isLikelySkewError(null)).toBe(false);
    expect(isLikelySkewError(undefined)).toBe(false);
    expect(isLikelySkewError("Failed to find Server Action")).toBe(false);
  });
});

describe("reloadForNewVersion", () => {
  beforeEach(() => vi.unstubAllGlobals());
  it("reloads once, then the loop guard blocks a second reload", () => {
    const { reload } = stubBrowser();
    expect(reloadForNewVersion()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForNewVersion()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("allows another reload after the guard window", () => {
    vi.useFakeTimers();
    const { reload } = stubBrowser();
    expect(reloadForNewVersion()).toBe(true);
    vi.advanceTimersByTime(11_000);
    expect(reloadForNewVersion()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
  it("delays the reload when asked", () => {
    vi.useFakeTimers();
    const { reload } = stubBrowser();
    expect(reloadForNewVersion(900)).toBe(true);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(900);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("isNewVersionAvailable", () => {
  it("is true only when both ids exist and differ", () => {
    expect(isNewVersionAvailable("b", "a")).toBe(true);
    expect(isNewVersionAvailable("a", "a")).toBe(false);
  });
  it("is false when the field is missing or the client id is unset", () => {
    expect(isNewVersionAvailable(undefined, "a")).toBe(false);
    expect(isNewVersionAvailable(null, "a")).toBe(false);
    expect(isNewVersionAvailable("", "a")).toBe(false);
    expect(isNewVersionAvailable("b", "")).toBe(false);
    expect(isNewVersionAvailable(42, "a")).toBe(false);
  });
  it("defaults the client id to the (unset in tests) baked-in one: no bar", () => {
    expect(isNewVersionAvailable("anything")).toBe(false);
  });
});

describe("skew draft", () => {
  beforeEach(() => vi.unstubAllGlobals());
  it("round-trips once and clears", () => {
    stubBrowser();
    saveSkewDraft("my idea\nline 2");
    expect(takeSkewDraft()).toBe("my idea\nline 2");
    expect(takeSkewDraft()).toBeNull();
  });
  it("is safe without sessionStorage", () => {
    expect(() => saveSkewDraft("x")).not.toThrow();
    expect(takeSkewDraft()).toBeNull();
  });
});

describe("refreshForNewVersion", () => {
  it("lets listeners save a draft before the reload happens", () => {
    vi.unstubAllGlobals();
    stubBrowser();
    const order: string[] = [];
    const target = new EventTarget();
    const reload = vi.fn(() => order.push("reload"));
    vi.stubGlobal("window", {
      location: { reload },
      dispatchEvent: (e: Event) => target.dispatchEvent(e),
    });
    target.addEventListener(BEFORE_RELOAD_EVENT, () => {
      order.push("save");
      saveSkewDraft("half typed");
    });
    refreshForNewVersion();
    expect(order).toEqual(["save", "reload"]);
    expect(takeSkewDraft()).toBe("half typed");
  });
});
