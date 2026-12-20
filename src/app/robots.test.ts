import { afterEach, describe, expect, it, vi } from "vitest";
import robots from "./robots";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("robots", () => {
  it("indexing off: only the named preview bots get in (not /api/); everyone else is blocked", () => {
    vi.stubEnv("ALLOW_INDEXING", "");
    expect(robots()).toEqual({
      rules: [
        {
          userAgent: [
            "Twitterbot",
            "facebookexternalhit",
            "TelegramBot",
            "WhatsApp",
            "Discordbot",
            "Slackbot-LinkExpanding",
            "LinkedInBot",
          ],
          allow: "/",
          disallow: "/api/",
        },
        { userAgent: "*", disallow: "/" },
      ],
    });
  });

  it.each(["TRUE", "1", "yes"])("ALLOW_INDEXING=%s still counts as off", (value) => {
    vi.stubEnv("ALLOW_INDEXING", value);
    const rules = robots().rules;
    expect(Array.isArray(rules)).toBe(true);
    expect(rules).toContainEqual({ userAgent: "*", disallow: "/" });
  });

  it("indexing on: everyone allowed except /api/ (unchanged)", () => {
    vi.stubEnv("ALLOW_INDEXING", "true");
    expect(robots()).toEqual({
      rules: { userAgent: "*", allow: "/", disallow: "/api/" },
    });
  });
});
