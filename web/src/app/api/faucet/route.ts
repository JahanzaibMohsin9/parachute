// POST /api/faucet: devnet only. Mints 100 test USDC to a wallet so anyone
// can try Parachute without real money, and tops the wallet up to a little
// devnet SOL for fees if it is nearly empty. Disabled unless the cluster is
// devnet and the test mint's authority key is configured.
//
// The faucet's SOL is the scarce part, so it is rationed three ways:
// - per wallet: one drip a minute, USDC only while the wallet holds < $50,
//   and SOL only up to GAS_TARGET (enough to buy and claim cover);
// - per IP: IP_PER_HOUR drips an hour (per server instance);
// - globally: at most GLOBAL_PER_HOUR faucet transactions an hour, counted
//   from the faucet key's own on-chain history, so it holds across instances;
// and SOL drips stop while the faucet holds less than SOL_RESERVE, which keeps
// test USDC flowing (minting needs only fees and account rent).
import { NextResponse } from "next/server";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { configPda, decodeConfig } from "@parachute/sdk";
import { faucetAuthority, rpcUrl } from "@/lib/server";

export const runtime = "nodejs";

const AMOUNT = 100_000_000n; // 100 test USDC
const USDC_CEILING = 50_000_000n; // no more USDC while the wallet holds this much
// Buying cover briefly holds ~0.012 SOL of rent for the posted Pyth accounts
// (reclaimed in the same flow) plus ~0.002 for the policy until it is closed.
const GAS_FLOOR = 0.02 * LAMPORTS_PER_SOL; // top up wallets below this...
const GAS_TARGET = 0.03 * LAMPORTS_PER_SOL; // ...to this
const SOL_RESERVE = 0.3 * LAMPORTS_PER_SOL;
const IP_PER_HOUR = 5;
const GLOBAL_PER_HOUR = 40;
const HOUR = 3_600_000;

const byWallet = new Map<string, number>();
const byIp = new Map<string, number[]>();

function clientIp(req: Request): string {
  return req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

const refuse = (error: string, status = 429) => NextResponse.json({ error }, { status });

export async function POST(req: Request) {
  const authority = faucetAuthority();
  if (!authority) return refuse("Faucet is only available on devnet", 404);
  let owner: PublicKey;
  try {
    owner = new PublicKey((await req.json()).owner);
  } catch {
    return refuse("Invalid address", 400);
  }

  const now = Date.now();
  const key = owner.toBase58();
  if (now - (byWallet.get(key) ?? 0) < 60_000) return refuse("One faucet drip per minute. Try again shortly.");
  const ip = clientIp(req);
  const hits = (byIp.get(ip) ?? []).filter((t) => now - t < HOUR);
  if (hits.length >= IP_PER_HOUR) return refuse("This network has used its test USDC for the hour. Try again later.");

  const connection = new Connection(rpcUrl(), "confirmed");
  const [configInfo, recentSigs] = await Promise.all([
    connection.getAccountInfo(configPda()),
    connection.getSignaturesForAddress(authority.publicKey, { limit: GLOBAL_PER_HOUR }).catch(() => []),
  ]);
  if (!configInfo) return refuse("Parachute is not initialized", 503);
  const oldest = recentSigs[recentSigs.length - 1]?.blockTime;
  if (recentSigs.length >= GLOBAL_PER_HOUR && oldest && now / 1000 - oldest < 3_600)
    return refuse("The faucet is busy right now. Try again in a few minutes.");

  const mint = decodeConfig(configInfo.data).usdcMint;
  const ata = getAssociatedTokenAddressSync(mint, owner);
  const [ataInfo, ownerLamports, faucetLamports] = await Promise.all([
    connection.getTokenAccountBalance(ata).catch(() => null),
    connection.getBalance(owner),
    connection.getBalance(authority.publicKey),
  ]);
  const usdcHeld = ataInfo ? BigInt(ataInfo.value.amount) : 0n;
  const wantUsdc = usdcHeld < USDC_CEILING;
  const gas = ownerLamports < GAS_FLOOR ? Math.round(GAS_TARGET - ownerLamports) : 0;
  const canGas = gas > 0 && faucetLamports - gas >= SOL_RESERVE;
  if (!wantUsdc && !canGas) {
    return refuse(
      gas > 0
        ? "You already have test USDC, and the SOL faucet is running low. Get devnet SOL at faucet.solana.com."
        : "You already have enough test USDC and SOL to try Parachute.",
    );
  }

  const tx = new Transaction();
  if (wantUsdc)
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(authority.publicKey, ata, owner, mint),
      createMintToInstruction(mint, ata, authority.publicKey, AMOUNT),
    );
  if (canGas) tx.add(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: owner, lamports: gas }));
  tx.feePayer = authority.publicKey;

  byWallet.set(key, now);
  byIp.set(ip, [...hits, now]);
  try {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    tx.sign(authority);
    const signature = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    return NextResponse.json({
      signature,
      usdc: wantUsdc ? Number(AMOUNT) / 1e6 : 0,
      gasSol: canGas ? gas / LAMPORTS_PER_SOL : 0,
      gasNeeded: gas > 0 && !canGas,
    });
  } catch (e) {
    byWallet.delete(key); // a failed drip shouldn't cost the user their minute
    byIp.set(ip, hits);
    return refuse(`Faucet transaction failed: ${(e as Error).message.split("\n")[0]}`, 502);
  }
}
