/**
 * One instance of a piece of server state per Node PROCESS.
 *
 * Why: the production build runs two Turbopack runtimes in the one Node process
 * — the page / server-action layer (`.next/server/chunks/ssr/[turbopack]_runtime.js`)
 * and the route-handler layer (`.next/server/chunks/[turbopack]_runtime.js`) —
 * each with its own module cache. A plain module-level `let` therefore exists
 * TWICE: e.g. createPost/bootPost (actions) and GET /api/posts + /api/health
 * (routes) each had their own daily-spend counter and their own wallet mutex
 * (verified in the build output, 2026-12-16). `globalThis` is shared by both,
 * so state kept here is what the code always meant: one per process.
 *
 * Use only for state that is MEANT to be process-wide. Tests that need a fresh
 * value must reset it through the owning module's test seam.
 */
export function processGlobal<T>(key: string, init: () => T): T {
  const g = globalThis as unknown as Record<string, unknown>;
  const k = `__opencook_${key}`;
  if (!(k in g)) g[k] = init();
  return g[k] as T;
}
