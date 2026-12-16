"use client";

import { useCallback } from "react";
import { useBootContext } from "@/contexts/BootContext";
import { isLikelySkewError, reloadForNewVersion, UPDATING_NOTICE } from "@/lib/stale-deploy";

/**
 * For catch blocks around server-action calls. Returns `handleSkew(err)`: true if
 * `err` was a stale-deploy error and a reload is now scheduled (the friendly
 * notice is up — the caller should stop and not show its own failure), false if it
 * is some other error or the loop guard blocked the reload (show the normal failure).
 */
export function useSkewReload(): (err: unknown) => boolean {
  const { noticeBoot } = useBootContext();
  return useCallback(
    (err: unknown) => {
      if (!isLikelySkewError(err)) return false;
      if (!reloadForNewVersion(900)) return false;
      noticeBoot(UPDATING_NOTICE);
      return true;
    },
    [noticeBoot]
  );
}
