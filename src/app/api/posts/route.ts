import { type NextRequest, NextResponse } from "next/server";
import { getBootboard, getNewPosts, getPostCounts, getPosts, getUpdatedPosts } from "@/app/actions";
import { rateLimit } from "@/lib/rate-limit";
import { ambientTick } from "@/services/bsv/server-resolver";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() ?? "unknown";
  const rl = rateLimit(`posts:${ip}`, { limit: 120, windowMs: 60_000 });
  if (!rl.success) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  // Ambient clock: the server send-ledger resolver (re-sends held server
  // payments, records live ones) then the durable anchor sweep (drains
  // un-anchored posts) — no dedicated worker. Fire-and-forget, single-flight.
  void ambientTick();

  const sinceIdParam = request.nextUrl.searchParams.get("since_id");
  const sinceId = sinceIdParam !== null ? parseInt(sinceIdParam, 10) : null;
  // Client sends IDs of posts it has that are missing tx_id (chain icon)
  const pendingTxParam = request.nextUrl.searchParams.get("pending_tx");

  const pendingIds: number[] = pendingTxParam
    ? pendingTxParam.split(",").map(Number).filter(Number.isFinite).slice(0, 100)
    : [];

  // Client sends IDs of confirmed visible posts it wants live boot counts for
  const countsParam = request.nextUrl.searchParams.get("counts");
  const countIds: number[] = countsParam
    ? countsParam.split(",").map(Number).filter(Number.isFinite).slice(0, 100)
    : [];

  const [posts, bootboard, updated, counts] = await Promise.all([
    sinceId !== null && Number.isFinite(sinceId) && sinceId >= 0
      ? getNewPosts(sinceId)
      : getPosts(),
    getBootboard(),
    pendingIds.length > 0 ? getUpdatedPosts(pendingIds) : Promise.resolve([]),
    countIds.length > 0 ? getPostCounts(countIds) : Promise.resolve([]),
  ]);

  // `version` = this build's id (inlined by next.config.ts; null in dev). Open tabs
  // compare it with their own bundle to offer a refresh after a deploy.
  return NextResponse.json({
    posts,
    bootboard,
    updated,
    counts,
    version: process.env.NEXT_PUBLIC_BUILD_ID || null,
  });
}
