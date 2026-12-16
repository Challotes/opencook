/** The EntryStore seam + server kinds (Batch C step C0). */

import { describe, expect, it } from "vitest";
import { type EntryStore, memoryStorage, type SendEntry, SendLedger } from "./send-ledger";

const base = (txid: string, over: Partial<SendEntry> = {}): SendEntry => ({
  txid,
  rawTx: "00",
  address: "1A",
  inputs: [{ txid: "f".repeat(64), vout: 0 }],
  kind: "boot",
  createdAt: 1,
  lastSentAt: 1,
  state: "pending",
  ...over,
});

describe("SendLedger storage seam", () => {
  it("string storage keeps the { v: 1, entries } bytes", () => {
    const s = memoryStorage();
    new SendLedger(s).add(base("a".repeat(64)));
    const parsed = JSON.parse(s.value as string);
    expect(parsed.v).toBe(1);
    expect(parsed.entries).toHaveLength(1);
  });

  it("server kinds and optional server fields survive the JSON store", () => {
    const s = memoryStorage();
    const l = new SendLedger(s);
    l.add(
      base("a".repeat(64), {
        kind: "free_boot",
        actor: "1Booster",
        meta: '{"x":1}',
        nextSendAt: 5,
        sendFailures: 2,
      })
    );
    l.add(base("b".repeat(64), { kind: "post_log", inputs: [] }));
    const again = new SendLedger(s).all();
    expect(again.map((e) => e.kind)).toEqual(["free_boot", "post_log"]);
    expect(again[0]).toMatchObject({ actor: "1Booster", meta: '{"x":1}', nextSendAt: 5 });
  });

  it("an unknown kind is still dropped as malformed", () => {
    const s = memoryStorage(
      JSON.stringify({ v: 1, entries: [base("a".repeat(64), { kind: "x" as never })] })
    );
    expect(new SendLedger(s).all()).toHaveLength(0);
  });

  it("accepts an EntryStore directly", () => {
    let saved: SendEntry[] = [];
    const store: EntryStore = {
      load: () => saved.map((e) => ({ ...e })),
      save: (e) => (saved = e),
    };
    const l = new SendLedger(store);
    l.add(base("a".repeat(64)));
    l.setState("a".repeat(64), "held");
    expect(saved).toHaveLength(1);
    expect(saved[0].state).toBe("held");
  });
});
