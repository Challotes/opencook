import type { MetadataRoute } from "next";

/**
 * Dynamic robots.txt.
 *
 * Indexing is OFF by default (early-access / quiet launch) so a rough
 * opencook.fun can't be crawled/indexed. Going public = set ALLOW_INDEXING=true
 * (one env var, no code change — see LAUNCH_CHECKLIST Stage 4). Mirrors the
 * `robots` meta tag in layout.tsx; keep the two in sync.
 *
 * ⚠ THIS ALSO CONTROLS EVERY SOCIAL PREVIEW, NOT JUST GOOGLE. Twitterbot,
 * facebookexternalhit and the rest read robots.txt before fetching, so a bare
 * `Disallow: /` means no card renders anywhere — with no error and nothing in
 * any log to explain it. On 2026-08-18 the Twitter card was blank while the
 * tags, the absolute `og:image` and the image itself were all perfectly
 * correct. The quiet-launch decision reasoned about search indexing alone and
 * did not anticipate this. If the card is ever empty again, read this file
 * first.
 *
 * So while indexing is off, the link-preview bots in PREVIEW_BOTS get their
 * own group (everything except /api/), and every other bot — search engines
 * and AI crawlers included — still gets `Disallow: /`. A bot obeys the group
 * that names it and ignores `*`. Preview bots fetch to draw a card, not to
 * index, and the noindex meta tag in layout.tsx stays on regardless. Keep this
 * list to preview fetchers only: no general crawlers (e.g. Facebot) and no AI
 * crawlers.
 */
const PREVIEW_BOTS = [
  "Twitterbot",
  "facebookexternalhit",
  "TelegramBot",
  "WhatsApp",
  "Discordbot",
  "Slackbot-LinkExpanding",
  "LinkedInBot",
];

/**
 * ⚠ REQUEST-TIME, AND IT HAS TO BE — `ALLOW_INDEXING` CANNOT REACH A BUILD.
 *
 * `robots.ts` is a Route Handler that Next CACHES BY DEFAULT, so without this
 * the file is generated once during `next build` and served forever after.
 * That build runs before Railway's runtime service variables are applied
 * (true whichever builder is used — OpenCook's railway.toml uses nixpacks; a
 * Dockerfile also exists), so `process.env.ALLOW_INDEXING` can be undefined at
 * build time no matter what the dashboard says, and the baked answer is then
 * always `Disallow: /`.
 *
 * Found on the openbook fork, where it cost a full cycle: setting the variable
 * did nothing, a redeploy reused the built output, and a fresh build still did
 * not see it. Meanwhile the `robots` META TAG in layout.tsx flipped correctly on
 * its own, because the page is ISR and re-renders at RUNTIME where the variable
 * does exist — so one half of a single switch worked and the other half
 * silently did not.
 *
 * Forcing request-time evaluation makes both halves read the same environment
 * at the same moment. Passing the variable into the build instead would work
 * too, but it leaves a config switch whose behaviour depends on the host's
 * build setup, which is precisely the trap this comment exists to
 * describe. robots.txt is fetched rarely; rendering it per request costs
 * nothing worth measuring.
 */
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  const allowIndexing = process.env.ALLOW_INDEXING === "true";
  return allowIndexing
    ? { rules: { userAgent: "*", allow: "/", disallow: "/api/" } }
    : {
        rules: [
          { userAgent: PREVIEW_BOTS, allow: "/", disallow: "/api/" },
          { userAgent: "*", disallow: "/" },
        ],
      };
}
