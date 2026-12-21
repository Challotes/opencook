"use server";

import { headers } from "next/headers";
import { type BootAuth, verifyBootAuth } from "@/lib/boot-auth";
import { isCanonicalPubkey } from "@/lib/canonical-pubkey";
import { screenContent } from "@/lib/content-filter";
import { contentId } from "@/lib/content-id";
import { db } from "@/lib/db";
import { tryConsumeFreeBootForIp } from "@/lib/free-boot-cap";
import {
  hasDisallowedControlChars,
  MAX_POST_LENGTH,
  normalizePostContent,
} from "@/lib/post-content";
import { rateLimit } from "@/lib/rate-limit";
import {
  FREE_BOOT_COST_SATS,
  hasDailyBudget,
  postLogCostSats,
  recordDailySpend,
} from "@/lib/server-spend-budget";
import { generateAnonName } from "@/lib/utils";

async function getBsvSdk() {
  const { PublicKey, Signature } = await import("@bsv/sdk");
  return { PublicKey, Signature };
}

import { logPostOnChain } from "@/services/bsv/onchain";
import { serverLedgerFor } from "@/services/bsv/server-ledger";
import { ambientTick } from "@/services/bsv/server-resolver";
import { isServerSpendDisabled } from "@/services/bsv/wallet";
import { executeBoot } from "@/services/fairness/boot-orchestrator";
import { getBootPrice, getBootPriceForUser } from "@/services/fairness/pricing";
import type { BootboardData, BootboardHistoryRow, BootboardRow, Post } from "@/types";

export interface CreatePostResult {
  ok: boolean;
  reason?:
    | "bad_input"
    | "too_long"
    | "missing_pubkey"
    | "rate_limited"
    | "daily_limit"
    | "paused"
    | "invalid_signature"
    | "rejected_content";
}

export async function createPost(formData: FormData): Promise<CreatePostResult> {
  const raw = formData.get("content");
  if (typeof raw !== "string") return { ok: false, reason: "bad_input" };
  // Cheap pre-normalize bound (worst case every char is a newline → doubled by CRLF).
  if (raw.length > MAX_POST_LENGTH * 2) return { ok: false, reason: "too_long" };
  // Canonical LF + trimmed form — the multipart transport turns LF into CRLF, and the
  // client signed the LF string. This ONE string is verified, screened, stored and
  // logged on-chain. See lib/post-content.ts.
  const content = normalizePostContent(raw);
  if (content.length === 0) return { ok: false, reason: "bad_input" };
  if (content.length > MAX_POST_LENGTH) return { ok: false, reason: "too_long" };
  // Reject (never strip — the client signed these bytes) invisible C0/DEL control
  // chars other than tab/newline: no legit client sends them, and each expands to a
  // 6-byte JSON escape in the immutable on-chain record.
  if (hasDisallowedControlChars(content)) return { ok: false, reason: "bad_input" };

  const author = formData.get("author");
  const authorName =
    typeof author === "string" && /^anon_[a-z0-9]{4}$/.test(author) ? author : generateAnonName();

  const signature = formData.get("signature");
  const pubkey = formData.get("pubkey");

  if (typeof pubkey !== "string" || pubkey.trim().length === 0)
    return { ok: false, reason: "missing_pubkey" };
  // Only ONE spelling of a key may be stored: the post's pubkey is an identity
  // key (weights, creator bonus, price count, cid). Checked before the rate
  // limit, which is keyed on it. See lib/canonical-pubkey.ts.
  if (!isCanonicalPubkey(pubkey)) return { ok: false, reason: "invalid_signature" };

  const rl = rateLimit(`createPost:${pubkey}`, { limit: 10, windowMs: 60_000 });
  if (!rl.success) return { ok: false, reason: "rate_limited" };

  if (typeof signature !== "string") return { ok: false, reason: "invalid_signature" };
  try {
    const { PublicKey, Signature } = await getBsvSdk();
    const messageBytes = Array.from(new TextEncoder().encode(content));
    const verified = PublicKey.fromString(pubkey).verify(
      messageBytes,
      Signature.fromDER(signature, "hex")
    );
    if (!verified) return { ok: false, reason: "invalid_signature" };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }

  // Pre-publish content screen (Phase 3, thin-core, illegal-floor only). This is the
  // ONLY point that can stop content reaching the immutable chain — the OP_RETURN is
  // broadcast fire-and-forget right after the insert below. Best-effort + extensible;
  // permissive when CONTENT_DENYLIST is unset. See lib/content-filter.ts.
  if (!screenContent(content).ok) return { ok: false, reason: "rejected_content" };

  // Phase 4 abuse/cost gates — ALL run BEFORE the DB insert, so a refused post is
  // never inserted (the all-posts-on-chain invariant: never store a post we won't
  // fund on-chain). Run after the content screen so a rejected-content attempt
  // doesn't burn a legit user's daily cap.
  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";
  const envPostIpLimit = Number(process.env.ONCHAIN_POST_IP_LIMIT);
  const postIpDailyLimit =
    Number.isFinite(envPostIpLimit) && envPostIpLimit > 0 ? envPostIpLimit : 200;
  const ipRl = rateLimit(`postIp:${ip}`, { limit: postIpDailyLimit, windowMs: 24 * 60 * 60_000 });
  if (!ipRl.success) return { ok: false, reason: "daily_limit" };

  // Kill-switch + daily spend ceiling: REFUSE rather than insert-off-chain (a
  // post we can't fund on-chain must not exist). The durable sweep still anchors
  // already-accepted posts; these gates only block NEW acceptance.
  if (isServerSpendDisabled()) return { ok: false, reason: "paused" };
  if (!hasDailyBudget(postLogCostSats(content))) return { ok: false, reason: "paused" };

  const sigStr = typeof signature === "string" ? signature : null;
  const pkStr = typeof pubkey === "string" ? pubkey : null;
  // Chain-reproducible content id (sha256_hex(pubkey \n content)). pkStr is
  // always non-null here — createPost rejects a missing pubkey above.
  const cid = pkStr !== null ? contentId(pkStr, content) : null;

  const result = db
    .prepare(
      "INSERT INTO posts (content, author_name, signature, pubkey, content_id) VALUES (?, ?, ?, ?, ?)"
    )
    .run(content, authorName, sigStr, pkStr, cid);

  // Fire-and-forget: log on-chain. ONE tx per post (Batch C): logPostOnChain
  // records tx_id when live, leaves a held payment to the server resolver, and
  // counts the day's spend once when a signed payment exists.
  const postId = result.lastInsertRowid as number;
  void logPostOnChain(postId, {
    content,
    author: authorName,
    signature: sigStr,
    pubkey: pkStr,
    cid,
  }).catch((e) => {
    console.error(`OpenCook: on-chain logging failed for post ${postId}`, e);
  });

  // Ambient clock: settle held server payments + drain older un-anchored posts
  // (this one is too fresh to be swept). Fire-and-forget, single-flight.
  void ambientTick();

  return { ok: true };
}

export async function getPosts(beforeId?: number): Promise<Post[]> {
  if (beforeId !== undefined) {
    return db
      .prepare(`
      SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
      FROM posts p
      LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
        ON bc.post_id = p.id
      WHERE p.id < ?
      ORDER BY p.id DESC
      LIMIT 100
    `)
      .all(beforeId) as Post[];
  }
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    ORDER BY p.id DESC
    LIMIT 100
  `)
    .all() as Post[];
}

export async function getNewPosts(sinceId: number): Promise<Post[]> {
  if (!Number.isInteger(sinceId) || sinceId < 0) return [];
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id > ?
    ORDER BY p.id DESC
  `)
    .all(sinceId) as Post[];
}

/**
 * Get posts that have been updated since the client last saw them.
 * Currently this means posts that recently received a tx_id (on-chain confirmation).
 * Returns posts with id <= sinceId that have a tx_id (the client may have them without tx_id).
 */
export async function getUpdatedPosts(knownIds: number[]): Promise<Post[]> {
  if (!knownIds.length) return [];
  // Only check posts the client already has — return those that now have a tx_id
  const placeholders = knownIds.map(() => "?").join(",");
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id IN (${placeholders}) AND p.tx_id IS NOT NULL
    ORDER BY p.id DESC
  `)
    .all(...knownIds) as Post[];
}

export async function getOlderPosts(beforeId: number): Promise<Post[]> {
  if (!Number.isInteger(beforeId) || beforeId <= 0) return [];
  return getPosts(beforeId);
}

/** Oldest 100 posts, ascending (id 1 first) — the ORIGIN window. */
export async function getOldestPosts(): Promise<Post[]> {
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    ORDER BY p.id ASC
    LIMIT 100
  `)
    .all() as Post[];
}

/** Next 100 posts NEWER than afterId, ascending — ORIGIN mode reads forward. */
export async function getForwardPosts(afterId: number): Promise<Post[]> {
  if (!Number.isInteger(afterId) || afterId < 0) return [];
  return db
    .prepare(`
    SELECT p.*, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id > ?
    ORDER BY p.id ASC
    LIMIT 100
  `)
    .all(afterId) as Post[];
}

/**
 * Authoritative boot counts for a set of (confirmed, visible) posts. Lets the
 * feed poll refresh counts that change from ANY boot source — Bootboard re-boot,
 * another user, a server-funded free boost — not just this client's optimistic
 * +1. Lightweight: returns only `id` + `boot_count`, no post bodies.
 */
export async function getPostCounts(ids: number[]): Promise<{ id: number; boot_count: number }[]> {
  if (!ids.length) return [];
  const placeholders = ids.map(() => "?").join(",");
  return db
    .prepare(`
    SELECT p.id, COALESCE(bc.boot_count, 0) as boot_count
    FROM posts p
    LEFT JOIN (SELECT post_id, COUNT(*) as boot_count FROM bootboard GROUP BY post_id) bc
      ON bc.post_id = p.id
    WHERE p.id IN (${placeholders})
  `)
    .all(...ids) as { id: number; boot_count: number }[];
}

export async function getBootboard(): Promise<BootboardData> {
  const current = db
    .prepare(`
    SELECT b.*, p.content, p.author_name, p.signature
    FROM bootboard b
    JOIN posts p ON p.id = b.post_id
    WHERE b.held_until IS NULL
    ORDER BY b.booted_at DESC
    LIMIT 1
  `)
    .get() as BootboardRow | undefined;

  const history = db
    .prepare(`
    SELECT b.post_id, b.boosted_by, b.boosted_by_name, b.booted_at, b.held_until,
      CAST((julianday(b.held_until) - julianday(b.booted_at)) * 86400 AS INTEGER) as duration_seconds,
      p.content, p.author_name
    FROM bootboard b
    JOIN posts p ON p.id = b.post_id
    WHERE b.held_until IS NOT NULL
    ORDER BY b.held_until DESC
    LIMIT 50
  `)
    .all() as BootboardHistoryRow[];

  const stats = db
    .prepare(`
    SELECT COUNT(*) as total_boots FROM bootboard
  `)
    .get() as { total_boots: number };

  return { current: current ?? null, history, totalBoots: stats.total_boots };
}

export interface BootPostResult {
  processingMs: number;
  // Present on success
  success?: boolean;
  isFree?: boolean;
  txid?: string;
  recipients?: number;
  // Present when the client must handle payment
  requiresPayment?: boolean;
  bootPrice?: number;
  // Present on failure
  error?: string;
  // Free boost signed and in the server send ledger but not yet accepted — the
  // boost MAY be on-chain and the resolver finishes it. The client must treat
  // this as "submitted" and NOT offer a retry. No `error` is set. `txid` names
  // the ledger payment when known.
  indeterminate?: boolean;
  // With `indeterminate`: this was a RETAP answered from the send ledger — no new
  // boost was started and no grant was consumed, so the client must not count
  // another free boost as used.
  alreadyConfirming?: boolean;
  // The request carried no booster signature — a tab loaded before this deploy.
  // The client shows "Please reload the page." Nothing was spent.
  reload?: boolean;
  // Present with error "AUTH_STALE": the server clock, so a client whose clock
  // is off can re-sign once with a corrected timestamp. Nothing was spent.
  serverTime?: number;
}

/**
 * Start a boost. Requires the booster's signature over
 * `freeBootMessage(postId, boostedBy, auth.ts)` (lib/boot-message.ts): the
 * server verifies it and requires the address DERIVED from the verified pubkey
 * to equal `boostedBy`, so nobody can spend another identity's free grants (H5,
 * same pattern as the paid /api/boot-confirm). Fresh within ±5 min, single-use.
 */
export async function bootPost(
  postId: number,
  boostedBy: string,
  boostedByName: string,
  auth?: BootAuth
): Promise<BootPostResult> {
  const start = performance.now();

  // Input validation
  if (!Number.isInteger(postId) || postId <= 0) return { processingMs: 0, error: "Invalid postId" };
  if (typeof boostedBy !== "string" || boostedBy.length > 200 || boostedBy.trim().length === 0)
    return { processingMs: 0, error: "Invalid boostedBy" };
  if (typeof boostedByName !== "string" || boostedByName.trim().length === 0)
    return { processingMs: 0, error: "Invalid boostedByName" };

  // Coarse per-IP throttle BEFORE signature verification: verification costs an
  // SDK import + an ECDSA verify, so junk calls must be bounded before it. Same
  // IP extraction as the free-boot cap below. A missing IP shares ONE "unknown"
  // bucket (never fail open). Generous next to the per-identity 30/min limit
  // below; it only exists to make unauthenticated spam cheap to refuse.
  const hdrs = await headers();
  const ip =
    hdrs.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    hdrs.get("x-real-ip")?.trim() ||
    "unknown";
  const ipRl = rateLimit(`bootpost-ip:${ip}`, { limit: 30, windowMs: 60_000 });
  if (!ipRl.success) return { processingMs: 0, error: "Rate limit exceeded" };

  // Booster authentication — BEFORE anything that reads or spends a grant, the
  // per-IP free-boost bucket, or the server wallet.
  const verdict = await verifyBootAuth(postId, boostedBy, auth);
  if (!verdict.ok) {
    if (verdict.reason === "missing") {
      return { processingMs: 0, error: "RELOAD_REQUIRED", reload: true };
    }
    if (verdict.reason === "stale") {
      return { processingMs: 0, error: "AUTH_STALE", serverTime: Date.now() };
    }
    return { processingMs: 0, error: "Invalid signature" };
  }
  // From here on the identity is the VERIFIED one (equal to boostedBy).
  const booster = verdict.address;

  // 30 boots per minute per verified identity.
  const rl = rateLimit(`bootPost:${booster}`, { limit: 30, windowMs: 60_000 });
  if (!rl.success) return { processingMs: 0, error: "Rate limit exceeded" };

  // Check whether the per-identity grant would make this boot free (server pays)
  // or paid (client must build tx). A read only — nothing is consumed here.
  const { isFree: grantAllowsFree, price: bootPrice } = getBootPriceForUser(db, booster);

  // In-flight check (DECISIONS "Server wallet adopts the send ledger (Batch C)",
  // decision 4): this booster already has a FREE boost of this post that is
  // signed but not settled (pending / held / live-awaiting-record in the server
  // send ledger). Answer the retap with the same "confirming" result: no grant,
  // no per-IP free-boost slot, no daily budget, no wallet. The durable ledger
  // check survives restarts (it replaced the old in-memory retap guard, removed
  // 2026-12-16 as redundant). executeBoot
  // repeats the ledger check INSIDE the insert transaction (H3), so two
  // concurrent requests can't both start a payment. Applies ONLY when this boost
  // would otherwise be server-funded: a user whose grants are exhausted is never
  // blocked from PAYING. Keyed on the VERIFIED address.
  if (grantAllowsFree) {
    const inflight = serverLedgerFor(db).unresolvedFreeBoot(postId, booster);
    if (inflight) {
      void ambientTick();
      const processingMs = Math.round((performance.now() - start) * 100) / 100;
      return {
        processingMs,
        indeterminate: true,
        isFree: true,
        alreadyConfirming: true,
        txid: inflight?.txid,
      };
    }
  }

  // Per-IP cap on SERVER-FUNDED free boots — additive defense that STACKS WITH
  // the per-identity grant (whichever binds first wins). Only consult/consume
  // the IP bucket when the grant would otherwise make this free: paid boots cost
  // the server nothing, so they must NEVER be gated by the IP cap (a paying user
  // can't be blocked). Fails toward PAID. See DECISIONS.md "Per-IP free-boot cap".
  let isFree = grantAllowsFree;
  let effectiveBootPrice = bootPrice;
  if (grantAllowsFree) {
    if (!hasDailyBudget(FREE_BOOT_COST_SATS)) {
      // Daily server-spend ceiling reached → route this free boost to paid (the
      // boost still happens, the user funds it), exactly like grant exhaustion.
      isFree = false;
      effectiveBootPrice = getBootPrice(db);
    } else {
      if (!tryConsumeFreeBootForIp(ip)) {
        // IP cap binds → route to paid, exactly like grant exhaustion. The grant
        // path returns price 0, so recompute the real dynamic price for the client.
        isFree = false;
        effectiveBootPrice = getBootPrice(db);
      }
    }
  }

  if (!isFree) {
    // Paid boot: client must build and broadcast the split transaction itself,
    // then call /api/boot-confirm. Return the price so the client can proceed.
    const processingMs = Math.round((performance.now() - start) * 100) / 100;
    return { processingMs, requiresPayment: true, bootPrice: effectiveBootPrice, isFree: false };
  }

  // Free boot: server wallet pays, orchestrator handles the full workflow.
  const result = await executeBoot(db, postId, booster, boostedByName);

  const processingMs = Math.round((performance.now() - start) * 100) / 100;

  if (!result.success) {
    if (result.indeterminate) {
      // Signed and in the server send ledger, not yet accepted — the free boost
      // MAY be on-chain and WILL be re-sent (same bytes) + recorded by the
      // resolver. Tell the client "submitted" (NO error -> no "tap to retry").
      void ambientTick();
      if (result.alreadyConfirming) {
        // A concurrent request owns this boost (H3): nothing was spent by THIS
        // call — no daily-budget charge.
        return {
          processingMs,
          indeterminate: true,
          isFree: true,
          alreadyConfirming: true,
          txid: result.txid,
        };
      }
      // A signed server payment exists -> count it against the daily ceiling
      // once, here (resends never count).
      recordDailySpend(FREE_BOOT_COST_SATS);
      return { processingMs, indeterminate: true, isFree: true, txid: result.txid };
    }
    // Not free after all (grant exhausted concurrently, kill-switch, server
    // wallet can't cover it) — executeBoot signals this with isFree:false and
    // consumed nothing. Route to the paid path transparently.
    if (!result.isFree) {
      return { processingMs, requiresPayment: true, bootPrice: result.price, isFree: false };
    }
    return { processingMs, error: result.error ?? "Boot failed", isFree: true };
  }

  // Server wallet spent on this free boost — count it against the daily ceiling.
  recordDailySpend(FREE_BOOT_COST_SATS);

  return {
    processingMs,
    success: true,
    isFree: true,
    txid: result.txid,
    recipients: result.recipients,
  };
}
