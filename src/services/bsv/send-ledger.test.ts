import { describe, expect, it } from "vitest";
import {
  FINAL_RETENTION_MS,
  FOREIGN_CONFLICT_COOLDOWN_MS,
  MAX_FINAL_ENTRIES,
  memoryStorage,
  outpointKey,
  SEND_EXPIRY_MS,
  type SendEntry,
  SendLedger,
} from "./send-ledger";

const ADDR = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const tx = (n: number) => n.toString(16).padStart(64, "0");

function entry(n: number, over: Partial<SendEntry> = {}) {
  return {
    txid: tx(n),
    rawTx: `raw${n}`,
    address: ADDR,
    inputs: [{ txid: tx(1000 + n), vout: 0 }],
    change: { txid: tx(n), vout: 2, satoshis: 5_000 },
    postId: n,
    kind: "boot" as const,
    ...over,
  };
}

function setup(start = 1_000_000) {
  let now = start;
  const storage = memoryStorage();
  const ledger = new SendLedger(storage, () => now);
  return {
    storage,
    ledger,
    advance: (ms: number) => {
      now += ms;
    },
    reload: () => new SendLedger(storage, () => now),
  };
}

describe("SendLedger — add before broadcast + reservation", () => {
  it("add() persists a pending entry whose inputs are immediately reserved", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    expect(ledger.get(tx(1))?.state).toBe("pending");
    expect(ledger.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
  });

  it("add() is idempotent on txid (keeps the first entry)", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "held");
    ledger.add(entry(1));
    expect(ledger.all()).toHaveLength(1);
    expect(ledger.get(tx(1))?.state).toBe("held");
  });

  it("add() throws when storage can't persist (caller must not broadcast)", () => {
    const ledger = new SendLedger({
      read: () => null,
      write: () => {
        throw new Error("QuotaExceeded");
      },
    });
    expect(() => ledger.add(entry(1))).toThrow();
  });

  it("reserved outpoints survive a reload (new instance over the same storage)", () => {
    const { ledger, reload } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "held");
    const fresh = reload();
    expect(fresh.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
    expect(fresh.hasUnresolvedForPost(1)).toBe(true);
  });

  it("live and confirmed entries keep inputs reserved (they ARE spent)", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "live");
    expect(ledger.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
    ledger.setState(tx(1), "confirmed");
    expect(ledger.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
  });

  it("rejected releases inputs immediately", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "rejected");
    expect(ledger.reservedOutpoints().size).toBe(0);
    expect(ledger.hasUnresolvedForPost(1)).toBe(false);
  });

  it("rejected-by-foreign-conflict keeps its inputs reserved", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "rejected", { keepInputsReserved: true });
    expect(ledger.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
  });
});

describe("SendLedger — blockingEntryForPost", () => {
  it("returns the RECENT foreign-conflict loss, never a stale one listed earlier", () => {
    const { ledger, advance } = setup();
    ledger.add(entry(1, { postId: 9 }));
    ledger.setState(tx(1), "rejected", { keepInputsReserved: true });
    advance(FOREIGN_CONFLICT_COOLDOWN_MS + 1); // tx(1) is now stale
    ledger.add(entry(2, { postId: 9 }));
    ledger.setState(tx(2), "rejected", { keepInputsReserved: true });
    expect(ledger.blockingEntryForPost(9)?.txid).toBe(tx(2));
    advance(FOREIGN_CONFLICT_COOLDOWN_MS);
    expect(ledger.blockingEntryForPost(9)).toBeUndefined();
    expect(ledger.isPostBlocked(9)).toBe(false);
  });

  it("prefers an unresolved send over a cooldown loss", () => {
    const { ledger } = setup();
    ledger.add(entry(1, { postId: 9 }));
    ledger.setState(tx(1), "rejected", { keepInputsReserved: true });
    ledger.add(entry(2, { postId: 9, state: "held" }));
    expect(ledger.blockingEntryForPost(9)?.txid).toBe(tx(2));
  });
});

describe("SendLedger — spendable change", () => {
  it("held / pending change is NEVER spendable", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    expect(ledger.spendableChange(ADDR)).toEqual([]);
    ledger.setState(tx(1), "held");
    expect(ledger.spendableChange(ADDR)).toEqual([]);
  });

  it("live change is spendable until a later entry reserves it", () => {
    const { ledger } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "live");
    expect(ledger.spendableChange(ADDR).map((c) => c.txid)).toEqual([tx(1)]);
    // Boost 2 spends boost 1's change and is HELD.
    ledger.add(entry(2, { inputs: [{ txid: tx(1), vout: 2 }] }));
    ledger.setState(tx(2), "held");
    expect(ledger.spendableChange(ADDR)).toEqual([]);
  });

  it("change of a different identity is not offered", () => {
    const { ledger } = setup();
    ledger.add(entry(1, { address: "1OtherAddressxxxxxxxxxxxxxxxxxxxx" }));
    ledger.setState(tx(1), "live");
    expect(ledger.spendableChange(ADDR)).toEqual([]);
  });
});

describe("SendLedger — expiry and pruning", () => {
  it("24h expiry releases pending/held that never went live", () => {
    const { ledger, advance } = setup();
    ledger.add(entry(1));
    ledger.add(entry(2));
    ledger.setState(tx(2), "held");
    advance(SEND_EXPIRY_MS - 1);
    expect(ledger.expire()).toEqual([]);
    advance(2);
    expect(ledger.expire().sort()).toEqual([tx(1), tx(2)].sort());
    expect(ledger.get(tx(1))?.state).toBe("released");
    expect(ledger.reservedOutpoints().size).toBe(0);
  });

  it("24h expiry finalizes an unrecorded live entry WITHOUT releasing its inputs", () => {
    const { ledger, advance } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "live");
    advance(SEND_EXPIRY_MS + 1);
    ledger.expire();
    const e = ledger.get(tx(1));
    expect(e?.state).toBe("confirmed");
    expect(e?.unrecorded).toBe(true);
    expect(ledger.reservedOutpoints().has(outpointKey(tx(1001), 0))).toBe(true);
  });

  it("expire(attempted) only expires entries attempted in this pass", () => {
    const { ledger, advance } = setup();
    ledger.add(entry(1));
    ledger.add(entry(2));
    ledger.setState(tx(2), "live");
    advance(SEND_EXPIRY_MS + 1);
    expect(ledger.expire(new Set())).toEqual([]);
    expect(ledger.get(tx(1))?.state).toBe("pending");
    expect(ledger.expire(new Set([tx(2)]))).toEqual([tx(2)]);
    expect(ledger.get(tx(1))?.state).toBe("pending");
    expect(ledger.get(tx(2))?.state).toBe("confirmed");
  });

  it("prune never drops unresolved entries, however old", () => {
    const { ledger, advance } = setup();
    ledger.add(entry(1));
    ledger.setState(tx(1), "held");
    ledger.add(entry(2));
    ledger.setState(tx(2), "confirmed");
    advance(FINAL_RETENTION_MS * 10);
    ledger.prune();
    expect(ledger.get(tx(1))?.state).toBe("held");
    expect(ledger.get(tx(2))).toBeUndefined();
  });

  it("prune bounds FINAL entries to MAX_FINAL_ENTRIES (keeps unresolved)", () => {
    const { ledger, advance } = setup();
    for (let i = 1; i <= MAX_FINAL_ENTRIES + 20; i++) {
      ledger.add(entry(i));
      ledger.setState(tx(i), "rejected");
      advance(1);
    }
    ledger.add(entry(9999));
    ledger.prune();
    const all = ledger.all();
    expect(all.filter((e) => e.state === "rejected")).toHaveLength(MAX_FINAL_ENTRIES);
    expect(ledger.get(tx(9999))?.state).toBe("pending");
  });
});

describe("SendLedger — corrupt storage", () => {
  it("unparseable JSON → starts empty, raw text quarantined, next add works", () => {
    const storage = memoryStorage("{not json");
    const ledger = new SendLedger(storage);
    expect(ledger.all()).toEqual([]);
    expect(storage.quarantined).toBe("{not json");
    ledger.add(entry(1));
    expect(ledger.all()).toHaveLength(1);
  });

  it("valid entries survive malformed siblings", () => {
    const { storage, ledger } = setup();
    ledger.add(entry(1));
    const parsed = JSON.parse(storage.value as string);
    parsed.entries.push({ garbage: true }, null, 42);
    storage.value = JSON.stringify(parsed);
    expect(ledger.all().map((e) => e.txid)).toEqual([tx(1)]);
  });
});
