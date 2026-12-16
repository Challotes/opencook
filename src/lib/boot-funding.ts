import type { Transaction, TransactionInput } from "@bsv/sdk";

/**
 * Boot-confirm FUNDING BINDING (SECURITY_AUDIT C3b). A paid-boost confirm is
 * only recorded if the booter's key signed at least one input of the tx: some
 * input's unlocking script is a P2PKH-style `<sig> <pubkey>` pushing the
 * booter's VERIFIED compressed pubkey. Network acceptance (required before
 * recording) means every unlock validated against its prevout, and SIGHASH_ALL
 * means nobody can add an input to someone else's tx — so this proves the
 * booter funded THIS tx. Pure; never throws (odd scripts are non-matching).
 *
 * Shared by `/api/boot-confirm` and the client-boot tests (which assert every
 * tx the browser builds passes it).
 */

const MAX_DATA_PUSH_OP = 0x4e; // OP_PUSHDATA4 — opcodes 0x01..0x4e push data

/**
 * True iff `input`'s unlocking script is exactly two data pushes `<sig> <pubkey>`
 * whose pubkey is a 33-byte compressed key equal to `pubHex` (compared as
 * lowercase hex, so the caller's hex case doesn't matter).
 */
export function inputPushesPubkey(input: TransactionInput, pubHex: string): boolean {
  try {
    const chunks = input.unlockingScript?.chunks;
    if (!chunks || chunks.length !== 2) return false;
    const [sig, pub] = chunks;
    if (!sig.data || sig.data.length === 0 || sig.op < 1 || sig.op > MAX_DATA_PUSH_OP) {
      return false;
    }
    if (!pub.data || pub.data.length !== 33 || pub.op < 1 || pub.op > MAX_DATA_PUSH_OP) {
      return false;
    }
    let hex = "";
    for (const b of pub.data) hex += (b & 0xff).toString(16).padStart(2, "0");
    return hex === pubHex.toLowerCase();
  } catch {
    return false;
  }
}

/** True iff at least one input of `tx` is unlocked by `pubHex` (see above). */
export function txFundedByPubkey(tx: Transaction, pubHex: string): boolean {
  try {
    return tx.inputs.some((inp) => inputPushesPubkey(inp, pubHex));
  } catch {
    return false;
  }
}
