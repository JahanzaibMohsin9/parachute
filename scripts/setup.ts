// One-time setup after the program is deployed.
//
//   RPC_URL=https://api.devnet.solana.com npx tsx scripts/setup.ts
//
// Devnet: creates a test USDC mint whose mint authority is a separate faucet
// key (keys/faucet.json, created if missing; the web faucet uses it, so the
// admin key never has to live on a web host), funds that key with a little
// devnet SOL for gas drips, initializes Parachute and seeds the vault.
// Mainnet: set USDC_MINT to real USDC and SEED_USDC=0; deposit liquidity
// yourself from the app's Underwrite tab.
//
// Env: RPC_URL, ADMIN_KEYPAIR (default keys/admin.json),
//      QUOTE_SIGNER_KEYPAIR (default keys/quote-signer.json; only its public key is used),
//      FAUCET_KEYPAIR (default keys/faucet.json), FAUCET_SOL (default 2),
//      USDC_MINT, SEED_USDC (vault size to top up to; default 1000 on devnet), MAX_TVL_USDC (5000),
//      MAX_PAYOUT_USDC (100), MAX_LIABILITY_BPS (5000), MIN_DISTANCE_BPS (100), MAX_PRICE_AGE_SECS (20)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createMint,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  PROGRAM_ID,
  SOL_USD_FEED_ID,
  configPda,
  decodeConfig,
  depositIx,
  initializeIx,
  shareMintPda,
  vaultPda,
} from "../sdk/src/index.ts";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const admin = load(process.env.ADMIN_KEYPAIR ?? "keys/admin.json");
const quoteSigner = load(process.env.QUOTE_SIGNER_KEYPAIR ?? "keys/quote-signer.json").publicKey;
const faucetPath = process.env.FAUCET_KEYPAIR ?? "keys/faucet.json";
if (!existsSync(faucetPath)) writeFileSync(faucetPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const faucet = load(faucetPath);
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const isDevnet = RPC_URL.includes("devnet") || RPC_URL.includes("localhost") || RPC_URL.includes("127.0.0.1");

async function main() {
  const connection = new Connection(RPC_URL, "confirmed");
  console.log(`program ${PROGRAM_ID.toBase58()}  admin ${admin.publicKey.toBase58()}  rpc ${RPC_URL}`);
  if (!(await connection.getAccountInfo(PROGRAM_ID))) throw new Error("Program is not deployed on this cluster");

  let cfgInfo = await connection.getAccountInfo(configPda());
  let mint: PublicKey;
  if (cfgInfo) {
    mint = decodeConfig(cfgInfo.data).usdcMint;
    console.log(`already initialized; USDC mint ${mint.toBase58()}`);
  } else {
    if (process.env.USDC_MINT) mint = new PublicKey(process.env.USDC_MINT);
    else if (isDevnet) {
      mint = await createMint(connection, admin, faucet.publicKey, null, 6);
      console.log(`created test USDC mint ${mint.toBase58()} (mint authority: faucet ${faucet.publicKey.toBase58()})`);
    } else throw new Error("Set USDC_MINT on mainnet");

    const ix = initializeIx(admin.publicKey, mint, {
      quoteSigner,
      feedId: SOL_USD_FEED_ID,
      maxTvl: usdc(Number(process.env.MAX_TVL_USDC ?? 5_000)),
      maxPayout: usdc(Number(process.env.MAX_PAYOUT_USDC ?? 100)),
      maxLiabilityBps: Number(process.env.MAX_LIABILITY_BPS ?? 5_000),
      minDistanceBps: Number(process.env.MIN_DISTANCE_BPS ?? 100),
      maxPriceAgeSecs: Number(process.env.MAX_PRICE_AGE_SECS ?? 20),
    });
    const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [admin]);
    console.log(`initialized: ${sig}`);
    cfgInfo = await connection.getAccountInfo(configPda());
  }

  // The faucet pays its own fees and drips gas to empty demo wallets.
  if (isDevnet) {
    const want = Number(process.env.FAUCET_SOL ?? 2) * LAMPORTS_PER_SOL;
    const have = await connection.getBalance(faucet.publicKey);
    if (have < want * 0.9) {
      const sig = await sendAndConfirmTransaction(
        connection,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: faucet.publicKey, lamports: want - have })),
        [admin],
      );
      console.log(`funded faucet with ${(want - have) / LAMPORTS_PER_SOL} devnet SOL: ${sig}`);
    }
  }

  // Top the vault up to SEED_USDC (re-runnable: deposits only the difference).
  const target = Number(process.env.SEED_USDC ?? (isDevnet ? 1_000 : 0));
  const vaultUsdc = await connection.getAccountInfo(vaultPda()).then((a) => (a ? Buffer.from(a.data).readBigUInt64LE(64) : 0n));
  const seed = Math.floor(target - Number(vaultUsdc) / 1e6);
  if (seed > 0) {
    if (!isDevnet) throw new Error("Seeding by script is devnet-only; deposit from the app on mainnet");
    const adminUsdc = getAssociatedTokenAddressSync(mint, admin.publicKey);
    const adminShares = getAssociatedTokenAddressSync(shareMintPda(), admin.publicKey);
    const tx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, adminUsdc, admin.publicKey, mint),
      createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, adminShares, admin.publicKey, shareMintPda()),
      createMintToInstruction(mint, adminUsdc, faucet.publicKey, usdc(seed)),
      depositIx(admin.publicKey, mint, adminUsdc, adminShares, usdc(seed)),
    );
    const sig = await sendAndConfirmTransaction(connection, tx, [admin, faucet]);
    console.log(`seeded vault with ${seed} test USDC: ${sig}`);
  }
  console.log(decodeConfig(cfgInfo!.data));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
