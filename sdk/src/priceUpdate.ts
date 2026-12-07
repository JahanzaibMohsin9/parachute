// Encode and decode the Pyth Receiver's PriceUpdateV2 account.
// Encoding is for tests only (LiteSVM lets us write accounts directly).
// On a real cluster these accounts are written by the Pyth receiver.
import { PublicKey } from "@solana/web3.js";
import { ACCOUNT_DISC } from "./constants.ts";
import { Reader, Writer, bytesToHex, hexToBytes } from "./borsh.ts";

export interface PriceMessage {
  feedId: string;
  price: bigint;
  conf: bigint;
  exponent: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
}

/** Fixed size of the account the receiver allocates. */
export const PRICE_UPDATE_V2_LEN = 8 + 32 + 2 + 32 + 8 + 8 + 4 + 8 + 8 + 8 + 8 + 8;

export function encodePriceUpdateV2(
  m: PriceMessage,
  opts: { writeAuthority?: PublicKey; fullyVerified?: boolean; postedSlot?: bigint } = {},
): Uint8Array {
  const wr = new Writer()
    .bytes(hexToBytes(ACCOUNT_DISC.PriceUpdateV2))
    .pubkey(opts.writeAuthority ?? PublicKey.default);
  if (opts.fullyVerified ?? true) wr.u8(1);
  else wr.u8(0).u8(5); // Partial { num_signatures: 5 }
  wr.bytes(hexToBytes(m.feedId))
    .i64(m.price)
    .u64(m.conf)
    .i32(m.exponent)
    .i64(m.publishTime)
    .i64(m.prevPublishTime)
    .i64(m.emaPrice)
    .u64(m.emaConf)
    .u64(opts.postedSlot ?? 0n);
  const out = new Uint8Array(PRICE_UPDATE_V2_LEN);
  out.set(wr.toBytes());
  return out;
}

export function decodePriceUpdateV2(data: Uint8Array): { fullyVerified: boolean; message: PriceMessage } {
  if (bytesToHex(data.slice(0, 8)) !== ACCOUNT_DISC.PriceUpdateV2) throw new Error("not a PriceUpdateV2 account");
  const r = new Reader(data).skip(8 + 32);
  const fullyVerified = r.u8() === 1;
  if (!fullyVerified) r.u8();
  return {
    fullyVerified,
    message: {
      feedId: bytesToHex(r.bytes(32)),
      price: r.i64(),
      conf: r.u64(),
      exponent: r.i32(),
      publishTime: r.i64(),
      prevPublishTime: r.i64(),
      emaPrice: r.i64(),
      emaConf: r.u64(),
    },
  };
}
