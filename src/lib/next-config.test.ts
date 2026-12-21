import { afterEach, describe, expect, it, vi } from "vitest";

// The production CSP, byte for byte. Change it only on purpose, with a
// security-config review (DECISIONS "Review gates per kind of change").
// connect-src (2026-12-21, broadcaster step 3): WhatsOnChain, GorillaPool's
// legacy ARC, and the two BSV Broadcaster hosts; TAAL's shut-down ARC removed.
const CONNECT_SRC = [
  "'self'",
  "https://api.whatsonchain.com",
  "https://arc.gorillapool.io",
  "https://arcade.gorillapool.io",
  "https://arcade-us-1.bsvblockchain.tech",
];
const PRODUCTION_CSP = `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://ordfs.network https://ordinals.gorillapool.io; connect-src ${CONNECT_SRC.join(" ")}; font-src 'self'; frame-ancestors 'none'`;

async function cspFor(nodeEnv: string | undefined): Promise<string> {
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.resetModules();
  const mod = await import("../../next.config");
  const rules = await mod.default.headers?.();
  const csp = rules?.[0]?.headers.find((h) => h.key === "Content-Security-Policy")?.value;
  if (!csp) throw new Error("CSP header missing");
  return csp;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("next.config CSP", () => {
  it("production is byte-identical to the shipped policy (no unsafe-eval)", async () => {
    const csp = await cspFor("production");
    expect(csp).toBe(PRODUCTION_CSP);
    expect(csp).not.toContain("unsafe-eval");
  });

  it("development adds 'unsafe-eval' to script-src only", async () => {
    const csp = await cspFor("development");
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src");
    expect(csp.replace(" 'unsafe-eval'", "")).toBe(PRODUCTION_CSP);
  });

  it("fails closed: test and unset NODE_ENV never get unsafe-eval", async () => {
    expect(await cspFor("test")).toBe(PRODUCTION_CSP);
    expect(await cspFor(undefined)).toBe(PRODUCTION_CSP);
  });

  it("production keeps the load-bearing directives", async () => {
    const csp = await cspFor("production");
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-inline'; style-src");
    expect(csp).toContain(
      "img-src 'self' data: blob: https://ordfs.network https://ordinals.gorillapool.io"
    );
    expect(csp).toContain(`connect-src ${CONNECT_SRC.join(" ")};`);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("connect-src is exactly the allow-list: exact https hosts only, nothing dead or broad", async () => {
    const csp = await cspFor("production");
    const directive = csp.split("; ").find((d) => d.startsWith("connect-src "));
    expect(directive).toBeDefined();
    const tokens = (directive as string).split(" ").slice(1);
    expect(tokens).toEqual(CONNECT_SRC);
    for (const t of tokens.slice(1)) expect(t).toMatch(/^https:\/\/[a-z0-9.-]+$/);
    for (const banned of [
      "*",
      "http:",
      "ws:",
      "wss:",
      "data:",
      "blob:",
      "arc.taal.com",
      "bsvb.tech",
    ]) {
      expect(directive).not.toContain(banned);
    }
  });
});
