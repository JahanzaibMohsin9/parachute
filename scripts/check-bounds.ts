// Simulates set_config calls against the deployed program to show its bounds
// hold: an out-of-bounds setting is refused, the current settings pass.
// Nothing is sent.
//   RPC_URL=https://api.devnet.solana.com npx tsx scripts/check-bounds.ts
import { readFileSync } from "node:fs";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { configPda, decodeConfig, setConfigIx } from "../sdk/src/index.ts";

const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.ADMIN_KEYPAIR ?? "keys/admin.json", "utf8"))));
const connection = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");

async function simulate(label: string, args: Parameters<typeof setConfigIx>[1]) {
  const tx = new Transaction().add(setConfigIx(admin.publicKey, args));
  tx.feePayer = admin.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(admin);
  const r = await connection.simulateTransaction(tx);
  const code = r.value.logs?.find((l) => l.includes("Error Code"))?.replace(/.*Error Code: (\w+).*/, "$1");
  console.log(`${label}: ${r.value.err ? `refused (${code ?? JSON.stringify(r.value.err)})` : "accepted"}`);
}

async function main() {
  const c = decodeConfig((await connection.getAccountInfo(configPda()))!.data);
  console.log(`live: max price age ${c.maxPriceAgeSecs}s, min distance ${c.minDistanceBps} bps, liability ${c.maxLiabilityBps} bps`);
  await simulate("max price age 1 hour", { maxPriceAgeSecs: 3_600 });
  await simulate("min distance 0", { minDistanceBps: 0 });
  await simulate("current settings", { maxPriceAgeSecs: c.maxPriceAgeSecs });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
