// Build the transaction sequences that post a fully verified Pyth price
// update and then consume it in Parachute (buy_cover or trigger).
//
// The posting takes several transactions (the Wormhole VAA is written to an
// account and verified first). Parachute's own transaction is built here
// directly rather than by Pyth's packer, so the ed25519 quote check and
// `buy_cover` always sit next to each other in one transaction.
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type Signer,
  type TransactionInstruction,
} from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { PythSolanaReceiver } from "@pythnetwork/pyth-solana-receiver";
import { HermesClient } from "@pythnetwork/hermes-client";
import { PROGRAM_ID } from "./constants.ts";
import { buyCoverIx, triggerIx } from "./instructions.ts";
import { quoteSignatureIx, type Quote } from "./quote.ts";

/** Anything that can sign, e.g. a wallet adapter or an Anchor NodeWallet. */
export interface SignerWallet {
  publicKey: PublicKey;
  signTransaction<T extends VersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions<T extends VersionedTransaction>(txs: T[]): Promise<T[]>;
}

export interface TxWithSigners {
  tx: VersionedTransaction;
  signers: Signer[];
  label: string;
  /**
   * Set on the price-posting steps (false) and on the rent-reclaim steps that
   * close what they posted (true). Unset on the Parachute step itself.
   */
  cleanup?: boolean;
}

export interface LatestPrice {
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number;
  /** Base64 accumulator update to post on-chain. */
  updateData: string;
}

/** Hermes requires an API key since Pyth's Aug 2026 upgrade; it is sent as a Bearer token. Keep it server-side. */
export function hermes(url = "https://hermes.pyth.network", apiKey?: string) {
  return new HermesClient(url, apiKey ? { accessToken: apiKey } : {});
}

export async function fetchLatestPrice(client: HermesClient, feedId: string): Promise<LatestPrice> {
  const res = await client.getLatestPriceUpdates([feedId], { encoding: "base64", parsed: true });
  const p = res.parsed?.[0];
  if (!p) throw new Error("Hermes returned no parsed price");
  return {
    price: BigInt(p.price.price),
    conf: BigInt(p.price.conf),
    expo: p.price.expo,
    publishTime: p.price.publish_time,
    updateData: res.binary.data[0],
  };
}

function receiver(connection: Connection, wallet: SignerWallet) {
  // The receiver SDK only needs publicKey and the two sign methods.
  return new PythSolanaReceiver({ connection, wallet: wallet as never });
}

async function consumerTx(
  connection: Connection,
  payer: PublicKey,
  ixs: TransactionInstruction[],
  priorityMicroLamports: number,
): Promise<VersionedTransaction> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityMicroLamports }),
      ...ixs,
    ],
  }).compileToV0Message();
  return new VersionedTransaction(msg);
}

async function postAndConsume(
  connection: Connection,
  wallet: SignerWallet,
  updateData: string,
  feedId: string,
  buildIxs: (priceUpdate: PublicKey) => TransactionInstruction[],
  label: string,
  priorityMicroLamports: number,
): Promise<TxWithSigners[]> {
  const r = receiver(connection, wallet);
  const { postInstructions, priceFeedIdToPriceUpdateAccount, closeInstructions } =
    await r.buildPostPriceUpdateInstructions([updateData]);
  const priceUpdate =
    priceFeedIdToPriceUpdateAccount["0x" + feedId.replace(/^0x/, "")] ?? priceFeedIdToPriceUpdateAccount[feedId];
  if (!priceUpdate) throw new Error("price update account not found for feed");

  const fee = { computeUnitPriceMicroLamports: priorityMicroLamports };
  const post = await r.batchIntoVersionedTransactions(postInstructions, fee);
  const main = await consumerTx(connection, wallet.publicKey, buildIxs(priceUpdate), priorityMicroLamports);
  const close = await r.batchIntoVersionedTransactions(closeInstructions, fee);
  return [
    ...post.map((t, i) => ({ ...t, label: `Post Pyth price ${i + 1}/${post.length}`, cleanup: false })),
    { tx: main, signers: [], label },
    ...close.map((t) => ({ ...t, label: "Reclaim rent", cleanup: true })),
  ];
}

export async function buildBuyCoverTxs(args: {
  connection: Connection;
  wallet: SignerWallet;
  updateData: string;
  quote: Quote;
  signature: Uint8Array;
  quoteSigner: PublicKey;
  config: PublicKey;
  usdcMint: PublicKey;
  buyerUsdc: PublicKey;
  programId?: PublicKey;
  priorityMicroLamports?: number;
}): Promise<TxWithSigners[]> {
  const { quote } = args;
  return postAndConsume(
    args.connection,
    args.wallet,
    args.updateData,
    quote.feedId,
    (priceUpdate) => [
      quoteSignatureIx(args.config, quote, args.quoteSigner, args.signature),
      buyCoverIx(quote, args.usdcMint, args.buyerUsdc, priceUpdate, args.programId ?? PROGRAM_ID),
    ],
    "Buy cover",
    args.priorityMicroLamports ?? 50_000,
  );
}

export async function buildTriggerTxs(args: {
  connection: Connection;
  wallet: SignerWallet;
  updateData: string;
  feedId: string;
  policy: PublicKey;
  policyOwner: PublicKey;
  usdcMint: PublicKey;
  ownerUsdc: PublicKey;
  programId?: PublicKey;
  priorityMicroLamports?: number;
}): Promise<TxWithSigners[]> {
  return postAndConsume(
    args.connection,
    args.wallet,
    args.updateData,
    args.feedId,
    (priceUpdate) => [
      // The owner's USDC account must exist to receive the payout; the trigger caller pays its rent if needed.
      createAssociatedTokenAccountIdempotentInstruction(args.wallet.publicKey, args.ownerUsdc, args.policyOwner, args.usdcMint),
      triggerIx(args.policy, args.usdcMint, args.ownerUsdc, priceUpdate, args.programId ?? PROGRAM_ID),
    ],
    "Trigger payout",
    args.priorityMicroLamports ?? 50_000,
  );
}

/**
 * Sign every transaction with one wallet prompt, then send them in order,
 * waiting for each to confirm. The Parachute step must land after the price
 * is posted, so this never sends in parallel.
 */
export async function signAndSendInOrder(
  connection: Connection,
  wallet: SignerWallet,
  txs: TxWithSigners[],
  onProgress?: (label: string, signature: string) => void,
): Promise<string[]> {
  for (const t of txs) if (t.signers.length) t.tx.sign(t.signers);
  const signed = await wallet.signAllTransactions(txs.map((t) => t.tx));
  // All the transactions share a recent blockhash, so one expiry height covers them.
  const { lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const send = async (i: number) => {
    const sig = await connection.sendRawTransaction(signed[i].serialize(), { skipPreflight: false, maxRetries: 3 });
    const blockhash = signed[i].message.recentBlockhash;
    const res = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`${txs[i].label} failed: ${JSON.stringify(res.value.err)} (${sig})`);
    onProgress?.(txs[i].label, sig);
    return sig;
  };

  const sigs: string[] = [];
  let i = 0;
  try {
    for (; i < signed.length; i++) sigs.push(await send(i));
  } catch (e) {
    // The Parachute step failed after the price was posted (an expired quote,
    // NotTouched, a dropped connection). The rent-reclaim transactions are
    // already signed, so send them anyway rather than strand the posted
    // accounts' rent (~0.01 SOL). Best effort: the original error is what counts.
    if (txs[i]?.cleanup === undefined && i > 0) {
      for (let j = i + 1; j < signed.length; j++) {
        if (txs[j].cleanup) await send(j).catch(() => undefined);
      }
    }
    throw e;
  }
  return sigs;
}
