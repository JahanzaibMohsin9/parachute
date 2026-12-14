// Live devnet run of the app's own buy flow, with a keypair standing in for the
// browser wallet: faucet -> /api/quote -> fresh Pyth update -> buildBuyCoverTxs
// -> signAndSendInOrder, then checks the policy on-chain. Finally tries to
// trigger it at the live price and expects the program to refuse (NotTouched),
// which exercises the verified-Pyth path of `trigger` too.
//
//   APP_URL=http://localhost:3007 npx tsx scripts/e2e-devnet.ts
//
// Env: APP_URL (the running web app), RPC_URL, ADMIN_KEYPAIR (funds the trader
// with a little devnet SOL), TRADER_KEYPAIR (created if missing).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
  type VersionedTransaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  STATUS_ACTIVE,
  USDC_DECIMALS,
  configPda,
  decodeConfig,
  decodePolicy,
  fromPythUnits,
  policyPda,
  quoteFromJson,
} from "../sdk/src/index.ts";
import { buildBuyCoverTxs, buildTriggerTxs, signAndSendInOrder, fetchOnChainPrices, waitForFreshOnChainPrice, type PriceSource, type SignerWallet } from "../sdk/src/pyth.ts";

const APP = process.env.APP_URL ?? "http://localhost:3007";
// TOUCH_DEMO=<pct>: buy a cover this many percent from the price (e.g. 0.55) and
// leave it for the keeper to pay, instead of testing a refused trigger.
const TOUCH_DEMO = process.env.TOUCH_DEMO ? Number(process.env.TOUCH_DEMO) : null;
const SIDE = (process.env.SIDE ?? "long") as "long" | "short";
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));

const admin = load(process.env.ADMIN_KEYPAIR ?? "keys/admin.json");
const traderPath = process.env.TRADER_KEYPAIR ?? "keys/trader.json";
if (!existsSync(traderPath)) writeFileSync(traderPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const trader = load(traderPath);

const wallet: SignerWallet = {
  publicKey: trader.publicKey,
  async signTransaction<T extends VersionedTransaction>(tx: T) {
    tx.sign([trader]);
    return tx;
  },
  async signAllTransactions<T extends VersionedTransaction>(txs: T[]) {
    for (const tx of txs) tx.sign([trader]);
    return txs;
  },
};

const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
async function post(path: string, body: unknown) {
  const r = await fetch(`${APP}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}
async function priceWithUpdate(feed: string) {
  const r = await fetch(`${APP}/api/price?feed=${feed}&update=1`, { cache: "no-store" });
  const j = await r.json();
  if (!r.ok) throw new Error(`/api/price: ${JSON.stringify(j)}`);
  return j as { parsed: { price: { price: string; expo: number } }[]; binary: { data: string[] }; source: string };
}
/** As the web app does: post the signed update, or use Pyth's on-chain account when there is none. */
const sourceOf = async (j: Awaited<ReturnType<typeof priceWithUpdate>>, feed: string): Promise<PriceSource> =>
  j.binary.data[0] ? { updateData: j.binary.data[0] } : { priceUpdate: (await fetchOnChainPrices(connection, feed))[0].account };

async function main() {
  console.log("trader", trader.publicKey.toBase58());
  const cfg = decodeConfig((await connection.getAccountInfo(configPda()))!.data);
  const usdcMint = cfg.usdcMint;
  const traderUsdc = getAssociatedTokenAddressSync(usdcMint, trader.publicKey);

  // 1. Gas for the trader (devnet SOL only).
  const bal = await connection.getBalance(trader.publicKey);
  if (bal < 0.1 * LAMPORTS_PER_SOL) {
    const sig = await sendAndConfirmTransaction(
      connection,
      new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: trader.publicKey, lamports: 0.25 * LAMPORTS_PER_SOL })),
      [admin],
    );
    console.log("funded trader with 0.25 devnet SOL", explorer(sig));
  }

  // 2. Test USDC from the app's faucet.
  const usdcBefore = await connection.getTokenAccountBalance(traderUsdc).then((b) => BigInt(b.value.amount)).catch(() => 0n);
  if (usdcBefore < 10n * 10n ** BigInt(USDC_DECIMALS)) {
    const f = await post("/api/faucet", { owner: trader.publicKey.toBase58() });
    console.log("faucet", f.signature ? explorer(f.signature) : f);
  }

  // 3. Quote: a 10x long whose liquidation is ~9% below spot, $10 payout, 1 hour.
  const spotJson = await priceWithUpdate(cfg.feedId);
  const spot = Number(spotJson.parsed[0].price.price) * 10 ** spotJson.parsed[0].price.expo;
  const dist = TOUCH_DEMO !== null ? TOUCH_DEMO / 100 : 0.09;
  const triggerPrice = Number((spot * (SIDE === "long" ? 1 - dist : 1 + dist)).toFixed(4));

  // A visitor without a wallet gets an unsigned, indicative price.
  const preview = await post("/api/quote", { side: SIDE, triggerPrice, payoutUsd: 10, durationSecs: 3_600 });
  if (!preview.preview || preview.signature || preview.quote) throw new Error("preview quote should be unsigned");
  console.log(`preview quote (no wallet): premium $${preview.premiumUsd}, unsigned`);
  const q = await post("/api/quote", {
    buyer: trader.publicKey.toBase58(),
    side: SIDE,
    triggerPrice,
    payoutUsd: 10,
    durationSecs: 3_600,
  });
  console.log(`quote: spot $${spot.toFixed(2)}, trigger $${triggerPrice}, P(touch) ${(q.probability * 100).toFixed(2)}%, premium $${q.premiumUsd}`);

  // 4. Buy, exactly as the Protect button does.
  const quote = quoteFromJson(q.quote);
  const fresh = await priceWithUpdate(cfg.feedId);
  const source = await sourceOf(fresh, cfg.feedId);
  const txs = await buildBuyCoverTxs({
    connection,
    wallet,
    ...source,
    quote,
    signature: Uint8Array.from(Buffer.from(q.signature, "base64")),
    quoteSigner: new PublicKey(q.quoteSigner),
    config: configPda(),
    usdcMint,
    buyerUsdc: traderUsdc,
  });
  console.log(`price source: ${fresh.source}`);
  await signAndSendInOrder(
    connection,
    wallet,
    txs,
    (label, sig) => console.log(`  ${label}: ${explorer(sig)}`),
    source.priceUpdate ? () => waitForFreshOnChainPrice(connection, source.priceUpdate, cfg.feedId) : undefined,
  );

  const policyAddr = policyPda(trader.publicKey, quote.nonce);
  const p = decodePolicy((await connection.getAccountInfo(policyAddr))!.data);
  if (p.status !== STATUS_ACTIVE) throw new Error(`policy status ${p.status}, expected active`);
  if (p.payout !== quote.payout || p.premium !== quote.premium) throw new Error("policy terms don't match the quote");
  console.log(`policy ${policyAddr.toBase58()}: active, trigger $${fromPythUnits(p.triggerPrice, p.expo)}, expires ${new Date(p.expiryTs * 1000).toISOString()}`);

  if (TOUCH_DEMO !== null) {
    console.log("left for the keeper: it pays automatically if SOL touches the trigger within the hour");
    return;
  }

  // 5. Trigger at the live price: must be refused, since SOL is ~9% above the trigger.
  // (The on-chain account may still hold a price from before the cover started.)
  const now = await priceWithUpdate(cfg.feedId);
  let nowSource = await sourceOf(now, cfg.feedId);
  while (nowSource.priceUpdate) {
    const [latest] = await fetchOnChainPrices(connection, cfg.feedId);
    nowSource = { priceUpdate: latest.account };
    if (latest.publishTime >= p.startTs) break;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const ttxs = await buildTriggerTxs({
    connection,
    wallet,
    ...nowSource,
    feedId: cfg.feedId,
    policy: policyAddr,
    policyOwner: trader.publicKey,
    usdcMint,
    ownerUsdc: traderUsdc,
  });
  try {
    await signAndSendInOrder(connection, wallet, ttxs, (label, sig) => console.log(`  ${label}: ${explorer(sig)}`));
    throw new Error("trigger succeeded without a touch");
  } catch (e) {
    const logs = ((e as { logs?: string[] }).logs ?? []).join("\n") + String(e);
    if (!/NotTouched/.test(logs)) throw e;
    console.log("trigger at the live price refused with NotTouched, as expected");
  }
  const after = decodePolicy((await connection.getAccountInfo(policyAddr))!.data);
  console.log(`policy still ${after.status === STATUS_ACTIVE ? "active" : after.status}. E2E OK`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
