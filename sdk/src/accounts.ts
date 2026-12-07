import { PublicKey } from "@solana/web3.js";
import { ACCOUNT_DISC, PROGRAM_ID } from "./constants.ts";
import { Reader, bytesToHex } from "./borsh.ts";

const enc = new TextEncoder();

export const configPda = (programId = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("config")], programId)[0];
export const vaultPda = (programId = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("vault")], programId)[0];
export const shareMintPda = (programId = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("shares")], programId)[0];

export function u64le(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

export const policyPda = (owner: PublicKey, nonce: bigint, programId = PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([enc.encode("policy"), owner.toBytes(), u64le(nonce)], programId)[0];

export interface ConfigAccount {
  admin: PublicKey;
  quoteSigner: PublicKey;
  usdcMint: PublicKey;
  feedId: string;
  paused: boolean;
  maxTvl: bigint;
  maxPayout: bigint;
  maxLiabilityBps: number;
  minDistanceBps: number;
  maxPriceAgeSecs: number;
  totalLiability: bigint;
  policiesSold: bigint;
  policiesPaid: bigint;
}

export interface PolicyAccount {
  owner: PublicKey;
  feedId: string;
  side: number;
  triggerPrice: bigint;
  expo: number;
  payout: bigint;
  premium: bigint;
  startTs: number;
  expiryTs: number;
  nonce: bigint;
  status: number;
  settledPrice: bigint;
  settledPublishTime: number;
}

function checkDisc(data: Uint8Array, hex: string, name: string) {
  if (bytesToHex(data.slice(0, 8)) !== hex) throw new Error(`not a ${name} account`);
}

export function decodeConfig(data: Uint8Array): ConfigAccount {
  checkDisc(data, ACCOUNT_DISC.Config, "Config");
  const r = new Reader(data).skip(8);
  return {
    admin: r.pubkey(),
    quoteSigner: r.pubkey(),
    usdcMint: r.pubkey(),
    feedId: bytesToHex(r.bytes(32)),
    paused: r.bool(),
    maxTvl: r.u64(),
    maxPayout: r.u64(),
    maxLiabilityBps: r.u16(),
    minDistanceBps: r.u16(),
    maxPriceAgeSecs: r.u32(),
    totalLiability: r.u64(),
    policiesSold: r.u64(),
    policiesPaid: r.u64(),
  };
}

export function decodePolicy(data: Uint8Array): PolicyAccount {
  checkDisc(data, ACCOUNT_DISC.Policy, "Policy");
  const r = new Reader(data).skip(8);
  return {
    owner: r.pubkey(),
    feedId: bytesToHex(r.bytes(32)),
    side: r.u8(),
    triggerPrice: r.i64(),
    expo: r.i32(),
    payout: r.u64(),
    premium: r.u64(),
    startTs: Number(r.i64()),
    expiryTs: Number(r.i64()),
    nonce: r.u64(),
    status: r.u8(),
    settledPrice: r.i64(),
    settledPublishTime: Number(r.i64()),
  };
}

/** Byte offset of `owner` and `status` inside a Policy account (for getProgramAccounts filters). */
export const POLICY_OWNER_OFFSET = 8;
export const POLICY_STATUS_OFFSET = 8 + 32 + 32 + 1 + 8 + 4 + 8 + 8 + 8 + 8 + 8;
