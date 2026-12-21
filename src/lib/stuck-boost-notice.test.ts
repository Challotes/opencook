import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/services/bsv/broadcast", () => ({ broadcastTx: vi.fn() }));

import { longUnresolvedBoosts } from "@/services/bsv/client-boot";
import { getSendLedger, type SendEntry } from "@/services/bsv/send-ledger";
import {
  nextSeenList,
  parseSeenList,
  pickUnseenStuckBoosts,
  readSeenList,
  STUCK_BOOST_AFTER_MS,
  STUCK_BOOST_NOTICE,
  STUCK_BOOST_SEEN_KEY,
  writeSeenList,
} from "./stuck-boost-notice";

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}

describe("stuck-boost notice: helpers", () => {
  it("the copy is plain and makes no promise beyond 'not charged twice'", () => {
    expect(STUCK_BOOST_NOTICE).toBe("Your boost is still confirming. You won't be charged twice.");
    expect(STUCK_BOOST_AFTER_MS).toBe(30 * 60_000);
  });

  it("pickUnseenStuckBoosts keeps order and drops seen ones", () => {
    expect(pickUnseenStuckBoosts(["a", "b", "c"], new Set(["b"]))).toEqual(["a", "c"]);
    expect(pickUnseenStuckBoosts([], new Set())).toEqual([]);
  });

  it("nextSeenList de-duplicates and keeps only the newest `cap`", () => {
    expect(nextSeenList(["a", "b"], ["b", "c", "c"])).toEqual(["a", "b", "c"]);
    const many = Array.from({ length: 60 }, (_, i) => `t${i}`);
    const out = nextSeenList(many, ["new"]);
    expect(out).toHaveLength(50);
    expect(out.at(-1)).toBe("new");
    expect(out[0]).toBe("t11");
  });

  it("parseSeenList: anything but an array of strings is empty", () => {
    expect(parseSeenList('["a","b"]')).toEqual(["a", "b"]);
    for (const bad of [null, "", "not json", "{}", '["a",1]', "42", "null"]) {
      expect(parseSeenList(bad)).toEqual([]);
    }
  });

  it("read/write never throw (private mode, quota, missing storage)", () => {
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(readSeenList(throwing)).toEqual([]);
    expect(() => writeSeenList(throwing, ["a"])).not.toThrow();
    expect(readSeenList(undefined)).toEqual([]);
    expect(() => writeSeenList(undefined, ["a"])).not.toThrow();
    const mem = new MemStorage();
    writeSeenList(mem, ["x"]);
    expect(mem.getItem(STUCK_BOOST_SEEN_KEY)).toBe('["x"]');
    expect(readSeenList(mem)).toEqual(["x"]);
  });
});

describe("longUnresolvedBoosts: reads the browser send ledger only", () => {
  const NOW = 1_800_000_000_000;
  let storage: MemStorage;
  const entry = (txid: string, over: Partial<SendEntry>): SendEntry => ({
    txid,
    rawTx: "00",
    address: "1Booster",
    inputs: [{ txid: txid.replace(/./, "9"), vout: 0 }],
    kind: "boot",
    postId: 1,
    createdAt: NOW - STUCK_BOOST_AFTER_MS,
    lastSentAt: NOW,
    state: "held",
    ...over,
  });

  beforeEach(() => {
    storage = new MemStorage();
    vi.stubGlobal("localStorage", storage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("only paid boosts, only unresolved, only 30+ minutes old", () => {
    const l = getSendLedger();
    const id = (c: string) => c.repeat(64);
    l.add(entry(id("a"), {})); // held, exactly 30 min → yes
    l.add(entry(id("b"), { state: "pending", createdAt: NOW - STUCK_BOOST_AFTER_MS - 1 })); // yes
    l.add(entry(id("c"), { state: "live" })); // live but not recorded → yes
    l.add(entry(id("d"), { createdAt: NOW - STUCK_BOOST_AFTER_MS + 1 })); // 29:59 → no
    l.add(entry(id("e"), { kind: "consolidation" })); // not a boost → no
    l.add(entry(id("f"), { state: "confirmed" })); // finished → no
    l.add(entry(id("1"), { state: "rejected" })); // finished → no
    expect(longUnresolvedBoosts(STUCK_BOOST_AFTER_MS, NOW).sort()).toEqual(
      [id("a"), id("b"), id("c")].sort()
    );
  });

  it("does not change the ledger (read-only)", () => {
    const l = getSendLedger();
    l.add(entry("a".repeat(64), {}));
    const before = storage.getItem("opencook_send_ledger_v1");
    longUnresolvedBoosts(STUCK_BOOST_AFTER_MS, NOW);
    expect(storage.getItem("opencook_send_ledger_v1")).toBe(before);
  });

  it("never throws: corrupt or missing storage → []", () => {
    storage.setItem("opencook_send_ledger_v1", "{corrupt");
    expect(longUnresolvedBoosts(STUCK_BOOST_AFTER_MS, NOW)).toEqual([]);
    vi.stubGlobal("localStorage", undefined);
    expect(longUnresolvedBoosts(STUCK_BOOST_AFTER_MS, NOW)).toEqual([]);
  });
});
