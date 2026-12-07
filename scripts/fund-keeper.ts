// Devnet ops: create keys/keeper.json if missing and top it up to KEEPER_SOL
// (default 0.6) from keys/admin.json. The keeper only calls permissionless
// instructions (trigger, expire), so it runs with its own small hot key and
// the admin key never has to live on a server.
//
//   RPC_URL=https://api.devnet.solana.com npx tsx scripts/fund-keeper.ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";

const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const keeperPath = process.env.KEEPER_KEYPAIR ?? "keys/keeper.json";
if (!existsSync(keeperPath)) writeFileSync(keeperPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const keeper = load(keeperPath);
const admin = load(process.env.ADMIN_KEYPAIR ?? "keys/admin.json");
const connection = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");

async function main() {
  const want = Number(process.env.KEEPER_SOL ?? 0.6) * LAMPORTS_PER_SOL;
  const have = await connection.getBalance(keeper.publicKey);
  if (have < want) {
    const sig = await sendAndConfirmTransaction(
      connection,
      new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: keeper.publicKey, lamports: want - have })),
      [admin],
    );
    console.log("funded", sig);
  }
  console.log("keeper", keeper.publicKey.toBase58(), (await connection.getBalance(keeper.publicKey)) / LAMPORTS_PER_SOL, "SOL");
  console.log("admin", (await connection.getBalance(admin.publicKey)) / LAMPORTS_PER_SOL, "SOL");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
