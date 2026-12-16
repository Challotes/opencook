"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { hasUnresolvedSends, resolvePendingSends } from "@/services/bsv/client-boot";

export type BootStatus = "idle" | "pending" | "sending" | "retrying" | "preparing" | "failed";

interface BootContextValue {
  bootingPostId: number | null;
  bootStatus: BootStatus;
  bootError: string | null;
  /** Quiet, non-error notice (e.g. "Boost sent — confirming…"). Auto-clears. */
  bootNotice: string | null;
  /** Whether the throttle is currently active (boots disabled) */
  throttled: boolean;
  /** Call when a boot starts — claims the global lock */
  claimBoot: (postId: number) => boolean;
  /** Update status while a boot is in progress */
  setStatus: (status: BootStatus) => void;
  /** Call on success or clean exit */
  releaseBoot: () => void;
  /** Call on failure — sets error, auto-resets after 5s */
  failBoot: (message: string) => void;
  /**
   * Call when a paid boost is SIGNED but not yet accepted/recorded (send ledger
   * owns it). Releases the lock like releaseBoot and shows a quiet notice —
   * NOT an error, and no "tap to retry" (a retry must never rebuild it).
   */
  noticeBoot: (message: string) => void;
  /** Whether the first-time consolidation warning has been dismissed */
  consolidationWarningDismissed: boolean;
  dismissConsolidationWarning: () => void;
}

/** Cooldown after each boot — a double-tap guard only. It is NOT what prevents
 *  double spends (an ARC orphan wait lasted ~9 min on 2026-12-15); the send
 *  ledger in client-boot does that. */
const BOOT_THROTTLE_MS = 3000;

/** How often unresolved signed payments are re-sent / recorded (send ledger). */
const RESOLVE_INTERVAL_MS = 60_000;

const BootContext = createContext<BootContextValue | null>(null);

export function BootProvider({ children }: { children: React.ReactNode }) {
  const [bootingPostId, setBootingPostId] = useState<number | null>(null);
  const [bootStatus, setBootStatus] = useState<BootStatus>("idle");
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootNotice, setBootNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [throttled, setThrottled] = useState(false);
  const [consolidationWarningDismissed, setConsolidationWarningDismissed] = useState(false);
  const failTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Authoritative lock — synchronous read/write so concurrent claimBoot() calls
  // can't both observe null and proceed (a real risk with React's batched
  // setState updates). The `bootingPostId` state mirrors this ref for render
  // purposes (disabled buttons etc.) but is NOT the source of truth for the
  // lock. See SECURITY_AUDIT.md OBS-N2.
  const bootingPostIdRef = useRef<number | null>(null);

  const startThrottle = useCallback(() => {
    setThrottled(true);
    if (throttleTimerRef.current) clearTimeout(throttleTimerRef.current);
    throttleTimerRef.current = setTimeout(() => {
      setThrottled(false);
      throttleTimerRef.current = null;
    }, BOOT_THROTTLE_MS);
  }, []);

  const claimBoot = useCallback((postId: number): boolean => {
    // Atomic check-and-claim. Returns false if another boot is in flight.
    if (bootingPostIdRef.current !== null) return false;
    bootingPostIdRef.current = postId;
    setBootingPostId(postId);
    return true;
  }, []);

  const setStatus = useCallback((status: BootStatus) => {
    setBootStatus(status);
  }, []);

  const releaseBoot = useCallback(() => {
    if (failTimerRef.current) {
      clearTimeout(failTimerRef.current);
      failTimerRef.current = null;
    }
    bootingPostIdRef.current = null;
    setBootingPostId(null);
    setBootStatus("idle");
    setBootError(null);
    startThrottle();
  }, [startThrottle]);

  const failBoot = useCallback(
    (message: string) => {
      setBootStatus("failed");
      setBootError(message);
      bootingPostIdRef.current = null;
      setBootingPostId(null);
      if (failTimerRef.current) clearTimeout(failTimerRef.current);
      failTimerRef.current = setTimeout(() => {
        setBootStatus("idle");
        setBootError(null);
        failTimerRef.current = null;
      }, 5000);
      startThrottle();
    },
    [startThrottle]
  );

  const noticeBoot = useCallback(
    (message: string) => {
      if (failTimerRef.current) {
        clearTimeout(failTimerRef.current);
        failTimerRef.current = null;
      }
      bootingPostIdRef.current = null;
      setBootingPostId(null);
      setBootStatus("idle");
      setBootError(null);
      setBootNotice(message);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = setTimeout(() => {
        setBootNotice(null);
        noticeTimerRef.current = null;
      }, 6000);
      startThrottle();
    },
    [startThrottle]
  );

  // Send-ledger resolver: re-send unresolved signed payments (same bytes) and
  // record them once live. Runs on load, on tab re-focus, and every ~60s; a
  // cheap no-op when nothing is unresolved; skipped while the tab is hidden.
  // Needs no identity/key — everything it sends was signed at boost time.
  useEffect(() => {
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!hasUnresolvedSends()) return;
      void resolvePendingSends();
    };
    tick();
    const interval = setInterval(tick, RESOLVE_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const dismissConsolidationWarning = useCallback(() => {
    setConsolidationWarningDismissed(true);
  }, []);

  return (
    <BootContext.Provider
      value={{
        bootingPostId,
        bootStatus,
        bootError,
        bootNotice,
        throttled,
        claimBoot,
        setStatus,
        releaseBoot,
        failBoot,
        noticeBoot,
        consolidationWarningDismissed,
        dismissConsolidationWarning,
      }}
    >
      {children}
    </BootContext.Provider>
  );
}

export function useBootContext(): BootContextValue {
  const ctx = useContext(BootContext);
  if (!ctx) throw new Error("useBootContext must be used inside <BootProvider>");
  return ctx;
}
