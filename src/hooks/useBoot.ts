"use client";

import { useCallback } from "react";
import { bootPost } from "@/app/actions";
import { useBootContext } from "@/contexts/BootContext";
import { useIdentityContext } from "@/contexts/IdentityContext";
import { useSkewReload } from "@/hooks/useSkewReload";
import { freeBootMessage } from "@/lib/boot-message";
import {
  clientSideBoot,
  consolidateUtxos,
  hasUnresolvedSendForPost,
  postBootConfirm,
  resolvePendingSends,
} from "@/services/bsv/client-boot";

export type { BootStatus } from "@/contexts/BootContext";

/** Quiet notice for a signed boost the send ledger is still confirming. */
const BOOST_CONFIRMING = "Boost sent — confirming…";
const WALLET_CONFIRMING = "Preparing your wallet — try again in a minute.";

export interface BootResult {
  success: boolean;
  /** Signed and sent, not yet accepted/recorded — NOT a failure; don't retry. */
  pending?: boolean;
  isFree?: boolean;
  needsFund?: { address: string; balance?: number; fee?: number };
}

interface UseBootOptions {
  onBooted?: () => void;
  onFreeBootUsed?: () => void;
  onFundNeeded?: (address: string, balance?: number, fee?: number) => void;
}

/**
 * Shared boot logic: free → server pays, paid → client trustless tx with consolidation.
 * Coordinates with BootContext for global "one boot at a time" state.
 */
export function useBoot(opts: UseBootOptions = {}) {
  const { onBooted, onFreeBootUsed, onFundNeeded } = opts;
  const {
    bootingPostId,
    bootStatus,
    bootError,
    claimBoot,
    setStatus,
    releaseBoot,
    failBoot,
    noticeBoot,
    consolidationWarningDismissed,
    dismissConsolidationWarning,
  } = useBootContext();

  const { sign } = useIdentityContext();
  const handleSkew = useSkewReload();

  const isBooting = bootingPostId !== null;

  /**
   * Call bootPost with the booster's signature (H5: the server verifies it and
   * derives the identity from it). If the server says our clock is off, re-sign
   * ONCE with the server's time — nothing is spent on an AUTH_STALE refusal.
   */
  const signedBootPost = useCallback(
    async (postId: number, address: string, name: string) => {
      const call = async (ts: number) => {
        const signed = await sign(freeBootMessage(postId, address, ts));
        if (!signed) return null;
        return bootPost(postId, address, name, {
          pubkey: signed.pubkey,
          ts,
          signature: signed.signature,
        });
      };
      const first = await call(Date.now());
      if (first?.error === "AUTH_STALE" && typeof first.serverTime === "number") {
        return call(first.serverTime);
      }
      return first;
    },
    [sign]
  );

  /**
   * "Tap to retry" is only offered when the send ledger has NO unresolved
   * payment for this post. Otherwise the boost is already signed/sent and a
   * retry could only rebuild it (double-pay) — show the quiet notice instead.
   */
  const failOrConfirming = useCallback(
    (postId: number): BootResult => {
      if (hasUnresolvedSendForPost(postId)) {
        noticeBoot(BOOST_CONFIRMING);
        return { success: false, pending: true };
      }
      failBoot("Boot failed, tap to retry.");
      return { success: false };
    },
    [failBoot, noticeBoot]
  );

  const boot = useCallback(
    async (
      postId: number,
      identity: { wif: string; address: string; name: string }
    ): Promise<BootResult> => {
      // claimBoot is atomic — returns false if another boot is in flight.
      // The previous check-then-claim pattern was a TOCTOU race; the lock now
      // lives in a synchronous ref inside BootContext. See SECURITY_AUDIT.md OBS-N2.
      if (!claimBoot(postId)) return { success: false };

      // A signed boost for this post is still pending / held / awaiting record
      // in the send ledger. Don't build another payment for it (that is exactly
      // the "tap to retry" double-pay of 2026-12-15) — nudge the resolver instead.
      if (hasUnresolvedSendForPost(postId)) {
        // An explicit tap may post this boost's confirm now, ignoring its backoff once.
        void resolvePendingSends({ nudgePostId: postId });
        noticeBoot(BOOST_CONFIRMING);
        return { success: false, pending: true };
      }

      setStatus("pending");

      // 2s timer: upgrade "pending" → "sending" if still pending
      const extendedTimer = setTimeout(() => {
        setStatus("sending");
      }, 2000);

      // 8s timer: upgrade to "preparing" to reset anxiety clock
      const preparingTimer = setTimeout(() => {
        setStatus("preparing");
      }, 8000);

      try {
        // Try server-side boot first (handles free boots). Signed by the booter.
        const result = await signedBootPost(postId, identity.address, identity.name);

        if (!result) {
          // Could not sign (identity locked mid-flow). Nothing was sent.
          clearTimeout(extendedTimer);
          clearTimeout(preparingTimer);
          failBoot("Boot failed, tap to retry.");
          return { success: false };
        }

        if (result.reload) {
          // This tab predates the server it is talking to. Nothing was spent.
          clearTimeout(extendedTimer);
          clearTimeout(preparingTimer);
          failBoot("Please reload the page.");
          return { success: false };
        }

        if (result.indeterminate) {
          // The server broadcast was sent but not confirmed (timeout, ARC orphan,
          // unknown answer, conflict) — the free boost MAY be on-chain. Do NOT
          // show a retry: a retry rebuilds a NEW tx and double-pays this post.
          // Show the same quiet notice as a pending paid boost; the grant was
          // already consumed server-side, and the feed poll surfaces the boost if
          // it is recorded. Phase 2 Build A + Phase 0 hotfix.
          clearTimeout(extendedTimer);
          clearTimeout(preparingTimer);
          // A guarded retap started no new boost — don't count another grant.
          if (!result.alreadyConfirming) onFreeBootUsed?.();
          onBooted?.();
          noticeBoot(BOOST_CONFIRMING);
          return { success: false, pending: true };
        }

        if (result.error) {
          clearTimeout(extendedTimer);
          clearTimeout(preparingTimer);
          failBoot("Boot failed, tap to retry.");
          return { success: false };
        }

        if (result.success && result.isFree) {
          clearTimeout(extendedTimer);
          clearTimeout(preparingTimer);
          onFreeBootUsed?.();
          onBooted?.();
          releaseBoot();
          return { success: true, isFree: true };
        }

        if (result.requiresPayment) {
          // Sync free boot state immediately
          onFreeBootUsed?.();

          setStatus("sending");
          clearTimeout(extendedTimer);

          const sharesRes = await fetch(
            `/api/boot-shares?postId=${postId}&pubkey=${encodeURIComponent(identity.address)}`
          );
          if (!sharesRes.ok) {
            clearTimeout(preparingTimer);
            failBoot("Boot failed, tap to retry.");
            return { success: false };
          }
          const sharesData = await sharesRes.json();

          let bootResult = await clientSideBoot(
            identity.wif,
            identity.address,
            postId,
            sharesData.shares,
            sharesData.bootPrice,
            (status) => setStatus(status),
            sharesData.postCid,
            identity.name
          );

          // Wallet too fragmented — consolidate first, then retry
          if (bootResult.status === "needs_consolidation") {
            clearTimeout(preparingTimer);
            setStatus("preparing");
            // Show first-time consolidation warning
            const consolidateResult = await consolidateUtxos(identity.wif, identity.address, () =>
              setStatus("preparing")
            );
            if (consolidateResult.status === "pending") {
              // Signed + owned by the send ledger; its output isn't spendable until
              // the network accepts it. Not an error — the user boosts again shortly.
              noticeBoot(WALLET_CONFIRMING);
              return { success: false, pending: true };
            }
            if (consolidateResult.status !== "success") {
              console.error("[useBoot] consolidation failed:", consolidateResult.error);
              failBoot("Boot failed, tap to retry.");
              return { success: false };
            }
            dismissConsolidationWarning();
            setStatus("sending");
            bootResult = await clientSideBoot(
              identity.wif,
              identity.address,
              postId,
              sharesData.shares,
              sharesData.bootPrice,
              (status) => setStatus(status),
              sharesData.postCid,
              identity.name
            );
          }

          clearTimeout(preparingTimer);

          if (bootResult.status === "insufficient_funds") {
            onFundNeeded?.(identity.address, bootResult.balance, bootResult.estimatedFee);
            releaseBoot();
            return {
              success: false,
              needsFund: {
                address: identity.address,
                balance: bootResult.balance,
                fee: bootResult.estimatedFee,
              },
            };
          }

          if (bootResult.status === "pending") {
            // The payment is SIGNED and owned by the send ledger, but the network
            // hasn't accepted it yet (e.g. ARC held it as an orphan). The resolver
            // re-sends the SAME tx and records it once live. Never "tap to retry":
            // a retry that rebuilds would double-pay (2026-12-15 incident).
            noticeBoot(BOOST_CONFIRMING);
            return { success: false, pending: true };
          }

          if (bootResult.status === "error" || bootResult.status === "broadcast_failed") {
            console.error("[useBoot] clientSideBoot failed:", bootResult.status, bootResult.error);
            return failOrConfirming(postId);
          }

          if (bootResult.status === "success" && bootResult.txid) {
            // The tx is LIVE. Post the boot-confirm body that client-boot signed and
            // stored in the send ledger BEFORE broadcasting (booter auth:
            // `boot:<postId>:<txid>`, SECURITY_AUDIT Step 7). On any non-recorded
            // outcome we NEVER rebuild a new tx — that would mint a new txid and
            // double-pay. The resolver re-posts the SAME body until recorded (the
            // server's txid replay guard makes repeats a clean 409).
            const outcome = await postBootConfirm(bootResult.txid);
            if (outcome === "recorded") {
              onBooted?.();
              releaseBoot();
              return { success: true };
            }
            if (outcome === "pending" || outcome === "retry" || outcome === "conflict") {
              noticeBoot(BOOST_CONFIRMING);
              return { success: false, pending: true };
            }
            // Terminal confirm failure AFTER a live broadcast: the money moved; do
            // NOT offer "tap to retry". Release quietly.
            console.error(
              "[useBoot] boot-confirm failed after broadcast — NOT retrying (tx already on-chain):",
              outcome
            );
            releaseBoot();
            return { success: false };
          }

          return failOrConfirming(postId);
        }

        // Free boot success (no requiresPayment flag)
        clearTimeout(extendedTimer);
        clearTimeout(preparingTimer);
        onBooted?.();
        releaseBoot();
        return { success: true };
      } catch (err) {
        clearTimeout(extendedTimer);
        clearTimeout(preparingTimer);
        // Stale bundle: the bootPost server action no longer exists on the server.
        // That call is the FIRST step (before anything is signed or spent), so a
        // reload loses nothing; any signed payment is already in the send ledger.
        if (handleSkew(err)) return { success: false };
        return failOrConfirming(postId);
      }
    },
    [
      claimBoot,
      signedBootPost,
      setStatus,
      releaseBoot,
      failBoot,
      noticeBoot,
      failOrConfirming,
      handleSkew,
      dismissConsolidationWarning,
      onBooted,
      onFreeBootUsed,
      onFundNeeded,
    ]
  );

  return {
    boot,
    isBooting,
    bootStatus,
    bootError,
    bootingPostId,
    consolidationWarningDismissed,
  };
}
