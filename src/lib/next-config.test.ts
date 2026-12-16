import { afterEach, describe, expect, it, vi } from "vitest";

// The production CSP exactly as shipped before the dev-only unsafe-eval change
// (captured from the pre-change code). Production output must stay byte-identical.
const PRODUCTION_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://ordfs.network https://ordinals.gorillapool.io; connect-src 'self' https://api.whatsonchain.com https://arc.taal.com https://arc.gorillapool.io; font-src 'self'; frame-ancestors 'none'";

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
    expect(csp).toContain(
      "connect-src 'self' https://api.whatsonchain.com https://arc.taal.com https://arc.gorillapool.io"
    );
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
