import fs from "node:fs";
import path from "node:path";
import { ARC } from "@bsv/sdk";
import { describe, expect, it, vi } from "vitest";
import { ARC_URL, broadcastTx } from "./broadcast";

describe("broadcastTx: the raw ARC seam, URL pinned", () => {
  it("broadcasts through a NEW ARC instance at the pinned GorillaPool URL and returns its result as is", async () => {
    expect(ARC_URL).toBe("https://arc.gorillapool.io");
    const answer = { status: "success", txid: "ab".repeat(32), message: "SEEN_ON_NETWORK" };
    const seen: unknown[] = [];
    const tx = {
      broadcast: vi.fn(async (b: unknown) => {
        seen.push(b);
        return answer;
      }),
    };
    expect(await broadcastTx(tx as never)).toBe(answer);
    expect(await broadcastTx(tx as never)).toBe(answer);
    expect(tx.broadcast).toHaveBeenCalledTimes(2);
    expect(seen[0]).toBeInstanceOf(ARC);
    expect((seen[0] as ARC).URL).toBe(ARC_URL);
    // Same as the SDK default: no API key, no custom headers, a fresh instance per call.
    expect((seen[0] as ARC).apiKey).toBeUndefined();
    expect(seen[1]).not.toBe(seen[0]);
  });

  it("nothing else in src builds an ARC client or calls .broadcast() with the SDK default", () => {
    const root = path.resolve(__dirname, "../..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f.name) && !/\.test\.tsx?$/.test(f.name)) {
          const src = fs.readFileSync(p, "utf8");
          const rel = path.relative(root, p).replace(/\\/g, "/");
          if (rel === "services/bsv/broadcast.ts") continue;
          if (/new ARC\(/.test(src) || /\.broadcast\(\s*\)/.test(src)) offenders.push(rel);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
