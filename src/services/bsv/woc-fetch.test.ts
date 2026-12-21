import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setWocDepsForTests, parseRetryAfterMs, wocGetText } from "./woc-fetch";

const URL_ = "https://api.whatsonchain.com/v1/bsv/main/address/1TestAddrXyz/unspent";

let sleeps: number[];
let clock: number;

function answers(...list: Array<Response | Error>) {
  const fn = vi.fn(async () => {
    const next = list.shift();
    if (!next) throw new Error("no more answers");
    if (next instanceof Error) throw next;
    return next;
  });
  __setWocDepsForTests({ fetch: fn as never });
  return fn;
}

beforeEach(() => {
  sleeps = [];
  clock = 0;
  __setWocDepsForTests({
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    random: () => 0.5, // jitter factor 1.0
  });
});

afterEach(() => {
  __setWocDepsForTests();
  vi.restoreAllMocks();
});

describe("wocGetText", () => {
  it("200 first try: one call, no sleep", async () => {
    const f = answers(new Response("[]", { status: 200 }));
    const r = await wocGetText(URL_, "unspent");
    expect(r).toEqual({ status: 200, ok: true, text: "[]" });
    expect(f).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("429 then 200: retried once", async () => {
    const f = answers(new Response("busy", { status: 429 }), new Response("ok", { status: 200 }));
    const r = await wocGetText(URL_, "unspent");
    expect(r.ok).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([300]);
  });

  it("503, 502 then 200: three calls", async () => {
    const f = answers(
      new Response("", { status: 503 }),
      new Response("", { status: 502 }),
      new Response("ok", { status: 200 })
    );
    expect((await wocGetText(URL_, "unspent")).text).toBe("ok");
    expect(f).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([300, 900]);
  });

  it("429 three times: returns the 429, no fourth call", async () => {
    const f = answers(
      new Response("", { status: 429 }),
      new Response("", { status: 429 }),
      new Response("", { status: 429 }),
      new Response("never", { status: 200 })
    );
    const r = await wocGetText(URL_, "unspent");
    expect(r).toEqual({ status: 429, ok: false, text: "" });
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("404 is a real answer: not retried", async () => {
    const f = answers(new Response("nf", { status: 404 }));
    const r = await wocGetText(URL_, "tx-hex");
    expect(r).toEqual({ status: 404, ok: false, text: "nf" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("network error then 200: retried", async () => {
    const f = answers(new TypeError("fetch failed"), new Response("ok", { status: 200 }));
    expect((await wocGetText(URL_, "unspent")).ok).toBe(true);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("network error every time: throws the last error after 3 calls", async () => {
    const f = answers(new TypeError("a"), new TypeError("b"), new TypeError("c"));
    await expect(wocGetText(URL_, "unspent")).rejects.toThrow("c");
    expect(f).toHaveBeenCalledTimes(3);
  });

  it("jitter stays within 50-150% of the base", async () => {
    __setWocDepsForTests({ random: () => 0 });
    answers(new Response("", { status: 429 }), new Response("ok", { status: 200 }));
    await wocGetText(URL_, "unspent");
    __setWocDepsForTests({ random: () => 0.999 });
    answers(new Response("", { status: 429 }), new Response("ok", { status: 200 }));
    await wocGetText(URL_, "unspent");
    expect(sleeps).toEqual([150, 450]);
  });

  it("Retry-After in seconds is honoured when it fits the budget", async () => {
    answers(
      new Response("", { status: 429, headers: { "retry-after": "2" } }),
      new Response("ok", { status: 200 })
    );
    expect((await wocGetText(URL_, "unspent")).ok).toBe(true);
    expect(sleeps).toEqual([2000]);
  });

  it("Retry-After too long for the budget: returns the 429 now", async () => {
    const f = answers(
      new Response("", { status: 429, headers: { "retry-after": "30" } }),
      new Response("never", { status: 200 })
    );
    const r = await wocGetText(URL_, "unspent");
    expect(r.status).toBe(429);
    expect(f).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it("Retry-After as an HTTP-date or junk is ignored", async () => {
    answers(
      new Response("", {
        status: 429,
        headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" },
      }),
      new Response("", { status: 429, headers: { "retry-after": "soon" } }),
      new Response("ok", { status: 200 })
    );
    expect((await wocGetText(URL_, "unspent")).ok).toBe(true);
    expect(sleeps).toEqual([300, 900]);
  });

  it("no retry when less than 1s of budget would be left", async () => {
    // First attempt "takes" 9s of the 10s budget.
    const f = vi.fn(async () => {
      clock += 9_000;
      return new Response("", { status: 503 });
    });
    __setWocDepsForTests({ fetch: f as never });
    const r = await wocGetText(URL_, "unspent");
    expect(r.status).toBe(503);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a stalled body read is aborted within the budget and not retried", async () => {
    __setWocDepsForTests({ now: () => Date.now() });
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("aborted", "AbortError"))
          );
          // never enqueues or closes: a stalled body
        },
      });
      return new Response(body, { status: 200 });
    });
    __setWocDepsForTests({ fetch: f as never });
    const started = Date.now();
    await expect(wocGetText(URL_, "unspent", 80)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("a hung request is aborted at the budget and not retried", async () => {
    __setWocDepsForTests({ now: () => Date.now() });
    const f = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(new DOMException("aborted", "AbortError"))
          );
        })
    );
    __setWocDepsForTests({ fetch: f as never });
    await expect(wocGetText(URL_, "unspent", 80)).rejects.toThrow();
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("retry log line names the kind of read, never the address or URL", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    answers(new Response("", { status: 429 }), new Response("ok", { status: 200 }));
    await wocGetText(URL_, "unspent");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain("unspent");
    expect(line).toContain("HTTP 429");
    expect(line).not.toContain("1TestAddrXyz");
    expect(line).not.toContain("whatsonchain");
  });
});

describe("parseRetryAfterMs", () => {
  it("parses whole seconds; rejects dates, junk, negatives and null", () => {
    expect(parseRetryAfterMs("3")).toBe(3000);
    expect(parseRetryAfterMs(" 0 ")).toBe(0);
    expect(parseRetryAfterMs("Wed, 21 Oct 2026 07:28:00 GMT")).toBeNull();
    expect(parseRetryAfterMs("1.5")).toBeNull();
    expect(parseRetryAfterMs("-1")).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });
});
