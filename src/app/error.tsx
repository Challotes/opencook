"use client";

import { useEffect, useState } from "react";
import { isLikelySkewError, reloadForNewVersion } from "@/lib/stale-deploy";

export default function ErrorPage({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [reloading, setReloading] = useState(false);

  useEffect(() => {
    if (!isLikelySkewError(error)) return;
    // Loop-guarded (see lib/stale-deploy.ts): if we just reloaded and are still
    // here it is a genuine error — leave the manual screen up.
    if (reloadForNewVersion()) setReloading(true);
  }, [error]);

  if (reloading) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="text-center px-4">
          <p className="text-zinc-400 text-sm">Updating to the latest version…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-black flex items-center justify-center">
      <div className="text-center space-y-4 px-4">
        <p className="text-zinc-200 text-sm">Something went wrong</p>
        <p className="text-zinc-500 text-xs leading-relaxed max-w-xs mx-auto">
          Refreshing the page usually fixes it. If it keeps happening, close this tab and open
          OpenCook again.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-black text-sm font-medium rounded-lg transition-colors"
        >
          Refresh
        </button>
      </div>
    </div>
  );
}
