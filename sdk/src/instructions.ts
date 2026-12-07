import {
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { IX, PROGRAM_ID } from "./constants.ts";
import { Writer, hexToBytes } from "./borsh.ts";
import { configPda, policyPda, shareMintPda, vaultPda } from "./accounts.ts";
import { writeQuote, type Quote } from "./quote.ts";

const w = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false): AccountMeta => ({ pubkey, isSigner, isWritable: false });

function ix(disc: string, keys: AccountMeta[], args: Writer = new Writer(), programId = PROGRAM_ID) {
  const data = new Writer().bytes(hexToBytes(disc)).bytes(args.toBytes()).toBytes();
  return new TransactionInstruction({ programId, keys, data: Buffer.from(data) });
}

export interface InitArgs {
  quoteSigner: PublicKey;
  feedId: string;
  maxTvl: bigint;
  maxPayout: bigint;
  maxLiabilityBps: number;
  minDistanceBps: number;
  maxPriceAgeSecs: number;
}

export function initializeIx(admin: PublicKey, usdcMint: PublicKey, a: InitArgs, programId = PROGRAM_ID) {
  const args = new Writer()
    .pubkey(a.quoteSigner)
    .bytes(hexToBytes(a.feedId))
    .u64(a.maxTvl)
    .u64(a.maxPayout)
    .u16(a.maxLiabilityBps)
    .u16(a.minDistanceBps)
    .u32(a.maxPriceAgeSecs);
  return ix(
    IX.initialize,
    [
      w(admin, true),
      w(configPda(programId)),
      r(usdcMint),
      w(vaultPda(programId)),
      w(shareMintPda(programId)),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    args,
    programId,
  );
}

export interface ConfigArgs {
  newAdmin?: PublicKey;
  quoteSigner?: PublicKey;
  paused?: boolean;
  maxTvl?: bigint;
  maxPayout?: bigint;
  maxLiabilityBps?: number;
  minDistanceBps?: number;
  maxPriceAgeSecs?: number;
}

export function setConfigIx(admin: PublicKey, a: ConfigArgs, programId = PROGRAM_ID) {
  const args = new Writer()
    .option(a.newAdmin, (x, v) => x.pubkey(v))
    .option(a.quoteSigner, (x, v) => x.pubkey(v))
    .option(a.paused, (x, v) => x.bool(v))
    .option(a.maxTvl, (x, v) => x.u64(v))
    .option(a.maxPayout, (x, v) => x.u64(v))
    .option(a.maxLiabilityBps, (x, v) => x.u16(v))
    .option(a.minDistanceBps, (x, v) => x.u16(v))
    .option(a.maxPriceAgeSecs, (x, v) => x.u32(v));
  return ix(IX.setConfig, [r(admin, true), w(configPda(programId))], args, programId);
}

export function depositIx(
  depositor: PublicKey,
  usdcMint: PublicKey,
  depositorUsdc: PublicKey,
  depositorShares: PublicKey,
  amount: bigint,
  programId = PROGRAM_ID,
) {
  return ix(
    IX.deposit,
    [
      r(depositor, true),
      r(configPda(programId)),
      r(usdcMint),
      w(vaultPda(programId)),
      w(shareMintPda(programId)),
      w(depositorUsdc),
      w(depositorShares),
      r(TOKEN_PROGRAM_ID),
    ],
    new Writer().u64(amount),
    programId,
  );
}

export function withdrawIx(
  withdrawer: PublicKey,
  usdcMint: PublicKey,
  withdrawerUsdc: PublicKey,
  withdrawerShares: PublicKey,
  shares: bigint,
  programId = PROGRAM_ID,
) {
  return ix(
    IX.withdraw,
    [
      r(withdrawer, true),
      r(configPda(programId)),
      r(usdcMint),
      w(vaultPda(programId)),
      w(shareMintPda(programId)),
      w(withdrawerUsdc),
      w(withdrawerShares),
      r(TOKEN_PROGRAM_ID),
    ],
    new Writer().u64(shares),
    programId,
  );
}

export function buyCoverIx(
  quote: Quote,
  usdcMint: PublicKey,
  buyerUsdc: PublicKey,
  priceUpdate: PublicKey,
  programId = PROGRAM_ID,
) {
  return ix(
    IX.buyCover,
    [
      w(quote.buyer, true),
      w(configPda(programId)),
      r(usdcMint),
      w(vaultPda(programId)),
      w(buyerUsdc),
      w(policyPda(quote.buyer, quote.nonce, programId)),
      r(priceUpdate),
      r(SYSVAR_INSTRUCTIONS_PUBKEY),
      r(TOKEN_PROGRAM_ID),
      r(SystemProgram.programId),
    ],
    writeQuote(new Writer(), quote),
    programId,
  );
}

export function triggerIx(
  policy: PublicKey,
  usdcMint: PublicKey,
  ownerUsdc: PublicKey,
  priceUpdate: PublicKey,
  programId = PROGRAM_ID,
) {
  return ix(
    IX.trigger,
    [
      w(configPda(programId)),
      r(usdcMint),
      w(vaultPda(programId)),
      w(policy),
      w(ownerUsdc),
      r(priceUpdate),
      r(TOKEN_PROGRAM_ID),
    ],
    new Writer(),
    programId,
  );
}

export function expireIx(policy: PublicKey, programId = PROGRAM_ID) {
  return ix(IX.expire, [w(configPda(programId)), w(policy)], new Writer(), programId);
}

export function closePolicyIx(owner: PublicKey, nonce: bigint, programId = PROGRAM_ID) {
  return ix(IX.closePolicy, [w(owner, true), w(policyPda(owner, nonce, programId))], new Writer(), programId);
}
