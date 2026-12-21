/**
 * SERVER-ONLY: which of the server's own payments go through the BSV
 * Broadcaster instead of legacy ARC (broadcaster step 6). DECISIONS
 * "Broadcaster: a switch with the BSV Broadcaster ready but off".
 *
 * Env `BSV_BROADCASTER_KINDS`: a comma list of kinds, e.g. `post_log` or
 * `post_log,free_boot`. Unset or empty (the default) = ARC for everything, so
 * deploying this changes nothing. Only `post_log` and `free_boot` are accepted;
 * anything else (incl. the browser's `boot` / `consolidation`, or a typo) is
 * ignored and reported by /api/health as `broadcaster_config_invalid`.
 * Changing it needs a restart, not a rebuild.
 *
 * ⚠ Do NOT set it until every pre-flip gate in DECISIONS is done.
 */

import { MOVABLE_KINDS, setProviderSelection } from "./broadcast-provider";
import { broadcasterProvider } from "./broadcaster-provider";
import type { SendKind } from "./send-ledger";

export interface BroadcastConfig {
  kinds: SendKind[];
  /** Rejected tokens, sanitized for a public endpoint (max 4, short, a-z_ only). */
  invalid: string[];
}

/** Pure parse of the env value. */
export function parseBroadcasterKinds(raw: string | undefined): BroadcastConfig {
  const kinds: SendKind[] = [];
  const invalid: string[] = [];
  for (const token of (raw ?? "").split(",")) {
    const t = token.trim().toLowerCase();
    if (!t) continue;
    if (MOVABLE_KINDS.has(t as SendKind)) {
      if (!kinds.includes(t as SendKind)) kinds.push(t as SendKind);
    } else if (invalid.length < 4) {
      invalid.push(/^[a-z_]{1,32}$/.test(t) ? t : "<invalid>");
    }
  }
  return { kinds, invalid };
}

/** The configured selection, read from env (no side effects; used by /api/health). */
export function serverBroadcastConfig(): BroadcastConfig {
  return parseBroadcasterKinds(process.env.BSV_BROADCASTER_KINDS);
}

/** Apply the env selection to this process. Cheap and idempotent; call before every server send. */
export function applyServerBroadcastConfig(): BroadcastConfig {
  const cfg = serverBroadcastConfig();
  setProviderSelection(cfg.kinds.length > 0 ? broadcasterProvider : null, cfg.kinds);
  return cfg;
}
