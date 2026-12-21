import type { NextConfig } from "next";

// Per-build identity, inlined into BOTH the server bundle (/api/posts reports it)
// and the client bundle (compared against it) via `env`. A new deploy always
// gets a new value: the build timestamp is the real discriminator (server-action IDs
// change on every rebuild, even of the same commit); the SHA part is cosmetic and
// empty if the platform does not expose it at build time.
// Dev/test: empty -> the "new version" bar is never shown. See lib/stale-deploy.ts.
const BUILD_ID =
  process.env.NODE_ENV === "production"
    ? `${(process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "").slice(0, 8)}-${Date.now().toString(36)}`
    : "";

/**
 * DEVELOPMENT ONLY. React's dev build needs eval(); without it every `next dev`
 * page load throws and pins the error overlay open. Fail-closed: only the exact
 * string "development" enables it (not "test", not unset). next-config.test.ts
 * enforces that it can never reach a production header.
 */
const IS_DEV = process.env.NODE_ENV === "development";

const nextConfig: NextConfig = {
  env: { NEXT_PUBLIC_BUILD_ID: BUILD_ID },
  reactCompiler: true,
  turbopack: {
    resolveAlias: {
      crypto: { browser: "./empty-module.mjs" },
      https: { browser: "./empty-module.mjs" },
      http: { browser: "./empty-module.mjs" },
      stream: { browser: "./empty-module.mjs" },
      buffer: { browser: "./empty-module.mjs" },
    },
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve = config.resolve || {};
      config.resolve.fallback = {
        ...config.resolve.fallback,
        crypto: false,
        https: false,
        http: false,
        stream: false,
        buffer: false,
      };
    }
    return config;
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              `script-src 'self' 'unsafe-inline'${IS_DEV ? " 'unsafe-eval'" : ""}`,
              "style-src 'self' 'unsafe-inline'",
              "img-src 'self' data: blob: https://ordfs.network https://ordinals.gorillapool.io",
              "connect-src 'self' https://api.whatsonchain.com https://arc.gorillapool.io https://arcade.gorillapool.io https://arcade-us-1.bsvblockchain.tech",
              "font-src 'self'",
              "frame-ancestors 'none'",
            ].join("; "),
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(self), geolocation=()",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
};

export default nextConfig;
