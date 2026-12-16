"use client";

import { useState } from "react";
import { isNewVersionAvailable, refreshForNewVersion } from "@/lib/stale-deploy";

/**
 * Thin in-flow bar (above the header, so it never covers the compose box) shown
 * when the feed poll reports a newer deploy than this tab's bundle. Never reloads
 * on its own — the user may be typing or reading. Dismissible per version.
 */
export function NewVersionBar({ serverVersion }: { serverVersion: string | null }) {
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!isNewVersionAvailable(serverVersion) || dismissed === serverVersion) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="shrink-0 flex items-center gap-1 border-b border-amber-500/30 bg-zinc-900 px-3 py-1.5 text-xs"
    >
      <button
        type="button"
        onClick={refreshForNewVersion}
        className="flex-1 text-center text-amber-300 hover:text-amber-200 transition-colors"
      >
        New version available — tap to refresh
      </button>
      <button
        type="button"
        onClick={() => setDismissed(serverVersion)}
        aria-label="Dismiss"
        className="px-2 text-zinc-500 hover:text-zinc-300 transition-colors"
      >
        ✕
      </button>
    </div>
  );
}
