import { Ed25519Program, PublicKey, TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { QUOTE_DOMAIN } from "./constants.ts";
import { Writer, hexToBytes } from "./borsh.ts";

/** Mirrors `Quote` in the Rust program, field for field and in order. */
export interface Quote {
  buyer: PublicKey;
  feedId: string; // 32-byte hex
  side: number; // 0 long (pays on a fall to trigger), 1 short (pays on a rise to trigger)
  triggerPrice: bigint; // in Pyth units: price * 10^-expo
  expo: number;
  payout: bigint; // USDC base units
  premium: bigint; // USDC base units
  durationSecs: number;
  validUntil: bigint; // unix seconds
  nonce: bigint;
}

export function writeQuote(w: Writer, q: Quote): Writer {
  return w
    .pubkey(q.buyer)
    .bytes(hexToBytes(q.feedId))
    .u8(q.side)
    .i64(q.triggerPrice)
    .i32(q.expo)
    .u64(q.payout)
    .u64(q.premium)
    .u32(q.durationSecs)
    .i64(q.validUntil)
    .u64(q.nonce);
}

/** The exact bytes the program expects to be signed: domain || config || borsh(quote). */
export function quoteMessage(config: PublicKey, q: Quote): Uint8Array {
  return new Writer().bytes(QUOTE_DOMAIN).pubkey(config).bytes(writeQuote(new Writer(), q).toBytes()).toBytes();
}

export function signQuote(config: PublicKey, q: Quote, signerSecretKey: Uint8Array): Uint8Array {
  return nacl.sign.detached(quoteMessage(config, q), signerSecretKey);
}

/** The ed25519 check that must sit directly before `buy_cover` in the transaction. */
export function quoteSignatureIx(
  config: PublicKey,
  q: Quote,
  signer: PublicKey,
  signature: Uint8Array,
): TransactionInstruction {
  return Ed25519Program.createInstructionWithPublicKey({
    publicKey: signer.toBytes(),
    message: quoteMessage(config, q),
    signature,
  });
}

/** JSON-safe form, for the quote API. */
export interface QuoteJson {
  buyer: string;
  feedId: string;
  side: number;
  triggerPrice: string;
  expo: number;
  payout: string;
  premium: string;
  durationSecs: number;
  validUntil: string;
  nonce: string;
}

export const quoteToJson = (q: Quote): QuoteJson => ({
  buyer: q.buyer.toBase58(),
  feedId: q.feedId,
  side: q.side,
  triggerPrice: q.triggerPrice.toString(),
  expo: q.expo,
  payout: q.payout.toString(),
  premium: q.premium.toString(),
  durationSecs: q.durationSecs,
  validUntil: q.validUntil.toString(),
  nonce: q.nonce.toString(),
});

export const quoteFromJson = (j: QuoteJson): Quote => ({
  buyer: new PublicKey(j.buyer),
  feedId: j.feedId,
  side: j.side,
  triggerPrice: BigInt(j.triggerPrice),
  expo: j.expo,
  payout: BigInt(j.payout),
  premium: BigInt(j.premium),
  durationSecs: j.durationSecs,
  validUntil: BigInt(j.validUntil),
  nonce: BigInt(j.nonce),
});
