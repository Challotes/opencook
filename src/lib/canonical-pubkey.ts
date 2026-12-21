/**
 * The one accepted text form of a post's public key: compressed (02/03 prefix)
 * and lowercase hex, 66 characters. It is exactly what the client sends
 * (identity.ts signPost re-derives it from the key every time).
 *
 * The SDK's PublicKey.fromString also accepts the same key in other spellings
 * (uppercase hex, uncompressed 04…), all mapping to the same address. A post
 * row's pubkey is used as an identity key (contributor weights, the creator
 * bonus, the price count, the content id), so only one spelling may ever be
 * stored. See DECISIONS "Posts accept only the standard pubkey form".
 */
export function isCanonicalPubkey(value: unknown): value is string {
  return typeof value === "string" && /^0[23][0-9a-f]{64}$/.test(value);
}
