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

function stubBrowser(opts: { blockedStorage?: boolean } = {}) {
  const store = new Map<string, string>();
  const reload = vi.fn();
  const target = new EventTarget();
  const win = {
    name: "",
    location: { reload },
    dispatchEvent: (e: Event) => target.dispatchEvent(e),
  };
  vi.stubGlobal(
    "sessionStorage",
    opts.blockedStorage
      ? {
          getItem: () => {
            throw new Error("blocked");
          },
          setItem: () => {
            throw new Error("blocked");
          },
          removeItem: () => {
            throw new Error("blocked");
          },
        }
      : {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => void store.set(k, v),
          removeItem: (k: string) => void store.delete(k),
        }
  );
  vi.stubGlobal("window", win);
  return { reload, target, win };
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
    saveSkewDraft("my idea\nline 2", "1Addr");
    expect(takeSkewDraft("1Addr")).toBe("my idea\nline 2");
    expect(takeSkewDraft("1Addr")).toBeNull();
  });
  it("drops a draft saved without an address (locked) — can't prove whose it is", () => {
    stubBrowser();
    saveSkewDraft("locked text", "");
    expect(takeSkewDraft("1Addr")).toBeNull();
  });
  it("overwrite=false keeps an already-saved draft (the unposted post wins)", () => {
    stubBrowser();
    saveSkewDraft("unposted post", "1Addr");
    saveSkewDraft("typed after", "1Addr", false);
    expect(takeSkewDraft("1Addr")).toBe("unposted post");
  });
  it("is safe without sessionStorage", () => {
    expect(() => saveSkewDraft("x")).not.toThrow();
    expect(takeSkewDraft()).toBeNull();
  });
});

describe("refreshForNewVersion", () => {
  it("lets listeners save a draft before the reload happens", () => {
    vi.unstubAllGlobals();
    const { target, reload } = stubBrowser();
    const order: string[] = [];
    reload.mockImplementation(() => order.push("reload"));
    target.addEventListener(BEFORE_RELOAD_EVENT, () => {
      order.push("save");
      saveSkewDraft("half typed", "addr1");
    });
    refreshForNewVersion();
    expect(order).toEqual(["save", "reload"]);
    expect(takeSkewDraft("addr1")).toBe("half typed");
  });
});

describe("automatic reloads", () => {
  beforeEach(() => vi.unstubAllGlobals());
  it("fire the before-reload event too (so a half-typed post is saved)", () => {
    vi.useFakeTimers();
    const { target, reload } = stubBrowser();
    const saved = vi.fn();
    target.addEventListener(BEFORE_RELOAD_EVENT, saved);
    expect(reloadForNewVersion(900)).toBe(true);
    expect(saved).not.toHaveBeenCalled(); // fires at reload time, after the delay
    vi.advanceTimersByTime(900);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
  it("still loop-guards when sessionStorage is blocked (window.name fallback)", () => {
    const { reload } = stubBrowser({ blockedStorage: true });
    expect(reloadForNewVersion()).toBe(true);
    expect(reloadForNewVersion()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("does not clobber a window.name someone else set", () => {
    const { win } = stubBrowser({ blockedStorage: true });
    win.name = "my-app";
    reloadForNewVersion();
    expect(win.name).toBe("my-app");
  });
});

describe("version ordering", () => {
  it("shows the bar only when the server build is newer", () => {
    expect(isNewVersionAvailable("-mxqkqj7m", "-mxqki39d")).toBe(true);
    expect(isNewVersionAvailable("-mxqki39d", "-mxqkqj7m")).toBe(false); // old instance
    expect(isNewVersionAvailable("abcd1234-mxqkqj7m", "-mxqki39d")).toBe(true);
  });
  it("falls back to inequality when ids are unparseable", () => {
    expect(isNewVersionAvailable("!!", "??")).toBe(true);
  });
});

describe("draft safety", () => {
  beforeEach(() => vi.unstubAllGlobals());
  it("is dropped for a different identity", () => {
    stubBrowser();
    saveSkewDraft("secret", "addrA");
    expect(takeSkewDraft("addrB")).toBeNull();
    expect(takeSkewDraft("addrA")).toBeNull(); // one-shot: already consumed
  });
  it("is dropped after 15 minutes", () => {
    vi.useFakeTimers();
    stubBrowser();
    saveSkewDraft("old", "a");
    vi.advanceTimersByTime(16 * 60_000);
    expect(takeSkewDraft("a")).toBeNull();
    vi.useRealTimers();
  });
});
