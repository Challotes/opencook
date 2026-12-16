import { type NextRequest, NextResponse } from "next/server";
import { recordArcClassified } from "@/lib/arc-status-stats";
import { txFundedByPubkey } from "@/lib/boot-funding";
import { bootConfirmMessage } from "@/lib/boot-message";
import {
  type ClassifiedBroadcast,
  classifyBroadcast,
  isNetworkAccepted,
} from "@/lib/broadcast-outcome";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { broadcastTx } from "@/services/bsv/broadcast";
import { getServerAddress } from "@/services/bsv/wallet";
import { FAIRNESS_CONFIG } from "@/services/fairness/config";

interface BootConfirmBody {
  postId: number;
  txid: string;
  rawTx?: string;
  booterPubkey: string; // hex compressed pubkey — VERIFIED; the credited address is derived from it
  signature: string; // DER hex over bootConfirmMessage(postId, txid)
  booterName: string;
}

export async function POST(req: NextRequest) {
  let body: BootConfirmBody;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { postId, txid, rawTx, booterPubkey, signature, booterName } = body;

  if (!Number.isInteger(postId) || postId <= 0) {
    return NextResponse.json({ error: "Invalid postId" }, { status: 400 });
  }
  if (typeof txid !== "string" || txid.trim().length === 0) {
    return NextResponse.json({ error: "Missing txid" }, { status: 400 });
  }

  // Validate txid format: must be exactly 64 hex characters
  if (!/^[a-fA-F0-9]{64}$/.test(txid.trim())) {
    return NextResponse.json({ error: "Invalid txid format" }, { status: 400 });
  }

  // Rate limit: 10 confirmations per minute per IP
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  const rl = rateLimit(`boot-confirm:${ip}`, { limit: 10, windowMs: 60_000 });
  if (!rl.success) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  // Replay protection: reject if this txid was already recorded
  const existingPayout = db
    .prepare("SELECT id FROM payouts WHERE txid = ? LIMIT 1")
    .get(txid.trim()) as { id: number } | undefined;
  if (existingPayout) {
    return NextResponse.json({ error: "Transaction already recorded" }, { status: 409 });
  }

  // Authenticate the booter: verify an ECDSA signature over the canonical boot
  // message and DERIVE the credited address from the verified pubkey. This binds
  // the boot record to the key that signed it, so a client cannot forge
  // `boosted_by` (boot-attribution forgery / framing). Matches the createPost
  // signature pattern. Fails closed (401) before any DB write or re-broadcast.
  // See SECURITY_AUDIT.md C3 / Step 7. The signature alone does not prove the
  // signer FUNDED the tx — that is the funding binding after the rawTx parse
  // (C3b), which also closes the old C3 residual (re-submitting a victim's
  // already-broadcast tx under the attacker's own key to self-credit).
  if (typeof booterPubkey !== "string" || booterPubkey.trim().length === 0) {
    return NextResponse.json({ error: "Missing booterPubkey" }, { status: 400 });
  }
  if (typeof signature !== "string" || signature.trim().length === 0) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }
  let booterAddress: string;
  // Compressed SEC encoding of the VERIFIED booter pubkey (lowercase hex) — the
  // same encoding the credited address is derived from. Used below to prove the
  // booter's key funded (signed an input of) the tx.
  let booterPubHex: string;
  try {
    const { PublicKey, Signature } = await import("@bsv/sdk");
    const message = bootConfirmMessage(postId, txid);
    const messageBytes = Array.from(new TextEncoder().encode(message));
    const pk = PublicKey.fromString(booterPubkey.trim());
    const verified = pk.verify(messageBytes, Signature.fromDER(signature.trim(), "hex"));
    if (!verified) {
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }
    booterAddress = pk.toAddress().toString();
    booterPubHex = (pk.toDER("hex") as string).toLowerCase();
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  // Verify the transaction by parsing the raw tx hex sent by the client.
  // The tx bytes are self-authenticating: txid = hash(bytes), so a forged
  // rawTx produces a different txid and fails the binding check below.
  // This removes the dependency on WhatsOnChain indexing (which has 5-30s+
  // propagation lag from ARC and can rate-limit the server).
  if (typeof rawTx !== "string" || rawTx.trim().length === 0) {
    return NextResponse.json({ error: "Missing rawTx" }, { status: 400 });
  }
  if (!/^[a-fA-F0-9]+$/.test(rawTx.trim()) || rawTx.trim().length % 2 !== 0) {
    return NextResponse.json({ error: "Invalid rawTx format" }, { status: 400 });
  }

  interface ParsedVout {
    sats: number;
    address: string | null;
  }
  let txVouts: ParsedVout[] = [];
  let parsed: import("@bsv/sdk").Transaction;
  try {
    const { Transaction, Utils } = await import("@bsv/sdk");
    const OP_DUP = 0x76;
    const OP_HASH160 = 0xa9;
    const OP_EQUALVERIFY = 0x88;
    const OP_CHECKSIG = 0xac;
    parsed = Transaction.fromHex(rawTx.trim());

    // Bind rawTx to claimed txid — prevents substitution attacks
    const parsedTxid = parsed.id("hex") as string;
    if (parsedTxid !== txid.trim()) {
      return NextResponse.json({ error: "rawTx does not match txid" }, { status: 400 });
    }

    // Extract (sats, address) from each output by matching P2PKH locking scripts.
    // Inspect chunks directly — P2PKH.lock() builds { op: 20, data } for the push,
    // which toASM() can render inconsistently across SDK versions.
    txVouts = parsed.outputs.map((out) => {
      const sats = out.satoshis ?? 0;
      let address: string | null = null;
      try {
        const chunks = out.lockingScript.chunks;
        if (
          chunks.length === 5 &&
          chunks[0].op === OP_DUP &&
          chunks[1].op === OP_HASH160 &&
          chunks[2].op === 20 &&
          chunks[2].data?.length === 20 &&
          chunks[3].op === OP_EQUALVERIFY &&
          chunks[4].op === OP_CHECKSIG
        ) {
          // toBase58Check defaults prefix=[0x00] (mainnet) and prepends it to
          // `bin`. Pass raw 20-byte hash, NOT versioned bytes, to avoid the
          // double-prefix that produces 35-char "11..." addresses.
          address = Utils.toBase58Check(chunks[2].data);
        }
      } catch {
        /* non-P2PKH output (e.g. OP_RETURN) — no address */
      }
      return { sats, address };
    });
  } catch (err) {
    console.error("[OpenCook] boot-confirm: rawTx parse failed", err);
    return NextResponse.json({ error: "Could not parse rawTx" }, { status: 400 });
  }

  // FUNDING BINDING (SECURITY_AUDIT C3b, 2026-12-16). The signature above only
  // proves the caller owns a key, not that the key paid for THIS tx — before
  // this check anyone could confirm the server's own post-anchor / free-boost
  // txs, an operator top-up, or another user's not-yet-recorded paid boost
  // under their own key and get the Bootboard, payout rows and boot_count
  // weight for free. Require at least ONE input whose unlocking script is a
  // P2PKH-style `<sig> <pubkey>` pushing the VERIFIED booter pubkey (compressed,
  // the encoding the credited address is derived from). The network acceptance
  // check below means every unlock validated against its prevout, and
  // SIGHASH_ALL means nobody can add an input to someone else's tx. "At least
  // one", not "all": enough for the invariant; the client signs every input
  // with the identity key that also signs the confirm. Deterministic → decided
  // before any DB write and before the ARC re-broadcast (the rate limit and the payouts replay SELECT run first). Never throws on an
  // odd script (treated as non-matching). See lib/boot-funding.ts.
  const fundedByBooter = txFundedByPubkey(parsed, booterPubHex);
  if (!fundedByBooter) {
    console.warn(
      `[OpenCook] boot-confirm: tx not funded by the booter — txid ${txid.slice(0, 16)}…`
    );
    return NextResponse.json(
      {
        error: "Transaction was not funded by the booter",
        code: "BOOT_NOT_FUNDED_BY_BOOTER",
      },
      { status: 422 }
    );
  }

  // Defense in depth: a txid the SERVER wallet signed (send ledger) or that
  // anchors a post is never a paid boost. Redundant with the funding binding
  // (the server key is not a booter key) unless the server key itself confirms
  // — kept because it is one indexed lookup + one scan and covers pre-ledger
  // anchors via posts.tx_id. 422 (terminal for the client, which finalises the
  // entry unrecorded), NOT 409: the client reads a non-TX_CONFLICT 409 as
  // "already recorded" and would show the boost as counted.
  const serverTx = db
    .prepare(
      "SELECT 1 FROM server_sends WHERE txid = ? UNION ALL SELECT 1 FROM posts WHERE tx_id = ? LIMIT 1"
    )
    .get(txid.trim(), txid.trim());
  if (serverTx) {
    console.warn(
      `[OpenCook] boot-confirm: refused a server/anchor tx as a boost — txid ${txid.slice(0, 16)}…`
    );
    return NextResponse.json(
      { error: "Transaction is not a boost payment", code: "BOOT_TX_IS_SERVER_TX" },
      { status: 422 }
    );
  }

  // booterName defaults to the server-derived booterAddress if not provided
  const displayName =
    typeof booterName === "string" && booterName.trim().length > 0
      ? booterName.trim()
      : booterAddress;

  // Validate the post exists and has a pubkey (so we can pay the creator)
  const post = db.prepare("SELECT id, pubkey FROM posts WHERE id = ?").get(postId) as
    | { id: number; pubkey: string | null }
    | undefined;

  if (!post) {
    return NextResponse.json({ error: "Post not found" }, { status: 404 });
  }
  if (!post.pubkey) {
    return NextResponse.json({ error: "Post is unsigned — cannot be booted" }, { status: 422 });
  }

  const platformAddress = getServerAddress();
  if (!platformAddress) {
    return NextResponse.json({ error: "Server wallet not configured" }, { status: 503 });
  }

  // Finding 6 (deep audit 2026-06-15): the tx is self-authenticating
  // (hash(rawTx)===txid, verified above) and the client only confirms a tx the
  // network accepted — the money has MOVED. RECORD what was actually paid on-chain;
  // do NOT recompute a fresh split and reject on mismatch. The pool weights/price
  // legitimately drift between the boot-shares quote and this confirm (every other
  // boot mutates bootboard → weights; a new post moves the price), and a
  // mismatch-reject would 400 an ALREADY-BROADCAST tx → the client retries →
  // a NEW txid double-pays (the replay guard at the top is txid-only).
  let creatorAddress: string;
  try {
    const { PublicKey } = await import("@bsv/sdk");
    creatorAddress = PublicKey.fromString(post.pubkey).toAddress().toString();
  } catch {
    return NextResponse.json({ error: "Invalid creator pubkey" }, { status: 422 });
  }

  // Sum on-chain sats per recipient address (the OP_RETURN output is non-P2PKH →
  // address null → naturally excluded).
  const onChainByAddr = new Map<string, number>();
  for (const vout of txVouts) {
    if (vout.address) {
      onChainByAddr.set(vout.address, (onChainByAddr.get(vout.address) ?? 0) + vout.sats);
    }
  }

  // CONSERVATION FLOOR — the one enforced invariant: the platform must receive at
  // least its floor-based cut. The platform address is the server wallet, NEVER
  // the booter, so this can't false-reject. Using the FLOOR (not the drift-prone
  // recomputed price) keeps it a fixed lower bound the client knows in advance, so
  // legitimate price/weight drift never trips it. Prevents recording a boot that
  // paid the platform ~nothing. ACCEPTED RESIDUAL: a client can under-pay the
  // *non-platform* contributors and still get a boot recorded — but that's their
  // own money, contributors are credited exactly what was sent on-chain (honest
  // ledger), and a per-contributor floor is impossible because the booter can
  // themselves be a pool recipient (it would false-reject a solo contributor).
  const minPlatform = Math.floor(FAIRNESS_CONFIG.bootPriceFloor * FAIRNESS_CONFIG.platformCut) - 2;
  const platformPaid = onChainByAddr.get(platformAddress) ?? 0;
  if (platformPaid < minPlatform) {
    console.warn(
      `[OpenCook] boot-confirm: platform underpaid — got ${platformPaid}, min ${minPlatform}, txid ${txid.slice(0, 16)}…`
    );
    return NextResponse.json(
      { error: "Transaction does not meet the minimum boot payout", code: "BOOT_UNDERPAID" },
      { status: 422 }
    );
  }

  // Every deterministic refusal (post / creator / floor) runs BEFORE the ARC
  // re-broadcast below: they depend only on the parsed rawTx outputs and the DB,
  // so a permanent refusal costs no ARC call (the client treats them as
  // terminal and stops re-posting). Order relative to the rate limit, replay
  // and signature checks is unchanged.
  //
  // Server re-broadcasts the signed tx via ARC as an idempotent safety net and
  // classifies the answer with the SHARED classifier (lib/broadcast-outcome.ts).
  // We RECORD ONLY a tx the network has (live / already_known). An orphan-held
  // tx is unverifiable — anyone can fabricate a parent — so held/indeterminate
  // (and anything else not network-accepted except a conflict) returns 202
  // pending and writes NOTHING; the client's send ledger re-sends
  // the same tx and re-posts this same body later (DECISIONS "Send ledger").
  // "held" is checked BEFORE conflict, and "missing inputs" is NOT a conflict.
  let classified: ClassifiedBroadcast;
  try {
    const raw = await broadcastTx(parsed);
    classified = classifyBroadcast(raw);
  } catch (e) {
    classified = classifyBroadcast(e instanceof Error ? e : new Error(String(e)));
  }
  // LOG-ONLY (F1 evidence); never throws. Outside the try so it can never turn
  // an answer into "indeterminate"; same classified rule as the server sends.
  recordArcClassified("boot_confirm", classified);

  if (!isNetworkAccepted(classified)) {
    const why = `${classified.code} ${classified.description}`.trim();
    if (classified.outcome === "conflict") {
      console.warn(`[OpenCook] boot-confirm: TX_CONFLICT for ${txid.slice(0, 16)}… — ${why}`);
      return NextResponse.json(
        {
          error: "Transaction conflicts with chain (inputs already spent)",
          code: "TX_CONFLICT",
        },
        { status: 409 }
      );
    }
    // held / indeterminate / rejected → 202 pending, write NOTHING. Even a
    // "rejected" answer is not terminal HERE: this re-broadcast is plain hex
    // with no source txs, so ARC can refuse it (460 / 401 / 403 / 404 / a
    // parent it can't see) for a tx the client already saw live. We must not
    // send EF server-side either — the source txs would come from the client,
    // and a fabricated parent could get an unverifiable tx accepted. The
    // client keeps re-posting the same body (bounded by its 24h ledger expiry).
    console.warn(
      `[OpenCook] boot-confirm: PENDING (${classified.outcome}) for ${txid.slice(0, 16)}… — ${why}`
    );
    return NextResponse.json(
      { status: "pending", code: "TX_PENDING", outcome: classified.outcome },
      { status: 202 }
    );
  }

  // Payout rows are built FROM the parsed on-chain outputs, ONE ROW PER ADDRESS
  // with its summed sats (`onChainByAddr`). A tx paying the same address in two
  // outputs is valid, but one row per output collides with
  // UNIQUE(txid, recipient_address) → the insert threw → the catch below turned
  // it into a false 409 "already recorded" with nothing written. The booter's
  // change (P2PKH back to booterAddress) is excluded. recipient_pubkey is just
  // an audit label — earnings joins on recipient_address (DECISIONS.md "Money
  // surfaces key on the BSV address"), so "" is fine for chain-derived pool
  // recipients.
  const chainPayouts = Array.from(onChainByAddr.entries())
    .filter(([address, sats]) => address !== booterAddress && sats > 0)
    .map(([address, sats]) => {
      if (address === platformAddress) {
        return { address, sats, payoutType: "platform", recipientPubkey: "platform" };
      }
      if (address === creatorAddress) {
        return {
          address,
          sats,
          payoutType: "boost_bonus",
          recipientPubkey: post.pubkey as string,
        };
      }
      return { address, sats, payoutType: "pool_share", recipientPubkey: "" };
    });

  // All SQLite writes wrapped in a single transaction. The replay check at the
  // top runs before several awaits, so two concurrent confirms for the SAME txid
  // can both pass it. better-sqlite3 transactions are synchronous (no
  // interleaving), so re-checking INSIDE the transaction makes exactly one
  // request record; the other gets the same clean 409 as a later replay. The
  // UNIQUE(txid, recipient_address) index is the backstop.
  let recorded: boolean;
  try {
    recorded = db.transaction((): boolean => {
      const already = db.prepare("SELECT id FROM payouts WHERE txid = ? LIMIT 1").get(txid.trim());
      if (already) return false;

      // Close the current bootboard holder
      db.prepare(`
      UPDATE bootboard SET held_until = datetime('now')
      WHERE held_until IS NULL
    `).run();

      // Insert the new bootboard entry.
      // boosted_by = BSV address (used for activity feed queries by address)
      // boosted_by_name = human-readable display name (anon_XXXX)
      const bootboardInsert = db
        .prepare(`
      INSERT INTO bootboard (post_id, boosted_by, boosted_by_name) VALUES (?, ?, ?)
    `)
        .run(postId, booterAddress, displayName);

      // Use the unique bootboard row ID as bootEventId so multiple boots on the
      // same post each get their own payout set — prevents double-counting in earnings.
      const bootEventId = bootboardInsert.lastInsertRowid as number;

      // Update or create boot_grants (paid boot — increment total_boots only)
      const existing = db
        .prepare("SELECT pubkey FROM boot_grants WHERE pubkey = ?")
        .get(booterAddress);

      if (existing) {
        db.prepare("UPDATE boot_grants SET total_boots = total_boots + 1 WHERE pubkey = ?").run(
          booterAddress
        );
      } else {
        db.prepare(
          "INSERT INTO boot_grants (pubkey, free_boots_used, total_boots) VALUES (?, 0, 1)"
        ).run(booterAddress);
      }

      // Record payouts FROM the verified on-chain outputs (Finding 6) — the earnings
      // ledger reflects what was actually paid, not a recomputed (drift-prone) split.
      for (const p of chainPayouts) {
        db.prepare(
          "INSERT INTO payouts (boot_event_id, recipient_pubkey, recipient_address, amount_sats, payout_type, txid) VALUES (?, ?, ?, ?, ?, ?)"
        ).run(bootEventId, p.recipientPubkey, p.address, p.sats, p.payoutType, txid);
      }
      return true;
    })();
  } catch (e) {
    if ((e as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE") {
      recorded = false;
    } else {
      throw e;
    }
  }
  if (!recorded) {
    return NextResponse.json({ error: "Transaction already recorded" }, { status: 409 });
  }

  return NextResponse.json({ success: true });
}
