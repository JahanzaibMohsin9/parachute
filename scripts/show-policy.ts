// Print a policy as the chain has it: terms, status, and for a paid policy the
// verified Pyth price it settled at. With a transaction signature, also shows
// that transaction's USDC movements, so a payout can be checked end to end.
//
//   npx tsx scripts/show-policy.ts <policy address> [payout tx signature]
//
// Env: RPC_URL (default devnet).
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  STATUS_ACTIVE,
  STATUS_EXPIRED,
  STATUS_PAID,
  USDC_DECIMALS,
  configPda,
  decodeConfig,
  decodePolicy,
  fromPythUnits,
  vaultPda,
} from "../sdk/src/index.ts";

const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const STATUS: Record<number, string> = { [STATUS_ACTIVE]: "ACTIVE", [STATUS_PAID]: "PAID", [STATUS_EXPIRED]: "EXPIRED" };
const usdc = (x: bigint) => `$${(Number(x) / 10 ** USDC_DECIMALS).toFixed(2)}`;
const px = (x: bigint, expo: number) => `$${fromPythUnits(x, expo).toFixed(4)}`;
const iso = (t: number) => new Date(t * 1000).toISOString();

async function main() {
  const [addr, sig] = process.argv.slice(2);
  if (!addr) throw new Error("usage: npx tsx scripts/show-policy.ts <policy address> [payout tx signature]");
  const c = new Connection(RPC, "confirmed");
  const info = await c.getAccountInfo(new PublicKey(addr));
  if (!info) throw new Error(`no account at ${addr} on ${RPC}`);
  const p = decodePolicy(info.data);
  const cfg = decodeConfig((await c.getAccountInfo(configPda()))!.data);

  console.log(`policy   ${addr}`);
  console.log(`owner    ${p.owner.toBase58()}`);
  console.log(`cover    ${p.side === 0 ? "long" : "short"}, pays ${usdc(p.payout)} if SOL ${p.side === 0 ? "<=" : ">="} ${px(p.triggerPrice, p.expo)}`);
  console.log(`premium  ${usdc(p.premium)}`);
  console.log(`window   ${iso(p.startTs)} .. ${iso(p.expiryTs)}`);
  console.log(`status   ${STATUS[p.status] ?? p.status}`);
  if (p.status === STATUS_PAID) {
    console.log(`settled  at ${px(p.settledPrice, p.expo)} (Pyth publish time ${iso(p.settledPublishTime)})`);
  }

  if (!sig) return;
  const tx = await c.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  if (!tx?.meta) throw new Error(`transaction ${sig} not found`);
  console.log(`\ntx       ${sig}`);
  console.log(`         ${tx.meta.err ? `FAILED ${JSON.stringify(tx.meta.err)}` : "succeeded"} in slot ${tx.slot} at ${iso(tx.blockTime ?? 0)}`);
  const keys = tx.transaction.message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
  const ownerAta = getAssociatedTokenAddressSync(cfg.usdcMint, p.owner, true);
  for (const b of tx.meta.postTokenBalances ?? []) {
    if (b.mint !== cfg.usdcMint.toBase58()) continue;
    const before = tx.meta.preTokenBalances?.find((x) => x.accountIndex === b.accountIndex);
    const delta = BigInt(b.uiTokenAmount.amount) - BigInt(before?.uiTokenAmount.amount ?? "0");
    const acct = keys.get(b.accountIndex)!;
    const who = acct.equals(ownerAta) ? "policy owner" : acct.equals(vaultPda()) ? "Parachute vault" : acct.toBase58();
    console.log(`         USDC ${delta >= 0n ? "+" : "-"}${usdc(delta < 0n ? -delta : delta)}  ${who}`);
  }
  console.log(`         https://explorer.solana.com/tx/${sig}${RPC.includes("devnet") ? "?cluster=devnet" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
