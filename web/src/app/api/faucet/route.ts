// POST /api/faucet: devnet only. Mints 100 test USDC to a wallet so anyone
// can try Parachute without real money, plus 0.05 devnet SOL for gas if the
// wallet is nearly empty. Disabled unless the cluster is
// devnet and the test mint's authority key is configured.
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
const GAS_FLOOR = 0.03 * LAMPORTS_PER_SOL; // top up wallets below this
const GAS_DRIP = 0.05 * LAMPORTS_PER_SOL;
const recent = new Map<string, number>();

export async function POST(req: Request) {
  const authority = faucetAuthority();
  if (!authority) return NextResponse.json({ error: "Faucet is only available on devnet" }, { status: 404 });
  let owner: PublicKey;
  try {
    owner = new PublicKey((await req.json()).owner);
  } catch {
    return NextResponse.json({ error: "Invalid address" }, { status: 400 });
  }
  const last = recent.get(owner.toBase58()) ?? 0;
  if (Date.now() - last < 60_000) return NextResponse.json({ error: "One faucet drip per minute" }, { status: 429 });
  recent.set(owner.toBase58(), Date.now());

  const connection = new Connection(rpcUrl(), "confirmed");
  const info = await connection.getAccountInfo(configPda());
  if (!info) return NextResponse.json({ error: "Parachute is not initialized" }, { status: 503 });
  const mint = decodeConfig(info.data).usdcMint;
  const ata = getAssociatedTokenAddressSync(mint, owner);
  const tx = new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(authority.publicKey, ata, owner, mint),
    createMintToInstruction(mint, ata, authority.publicKey, AMOUNT),
  );
  // Empty demo wallets also need a little devnet SOL: buying cover pays fees
  // and briefly holds rent for the posted Pyth accounts (reclaimed after).
  const gas = (await connection.getBalance(owner)) < GAS_FLOOR ? GAS_DRIP : 0;
  if (gas) tx.add(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: owner, lamports: gas }));
  tx.feePayer = authority.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(authority);
  try {
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    return NextResponse.json({ signature: sig, gasSol: gas / LAMPORTS_PER_SOL });
  } catch (e) {
    return NextResponse.json({ error: (e as Error).message }, { status: 500 });
  }
}
