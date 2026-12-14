// POST /api/quote: price and sign a cover quote for one buyer.
//
// The signature is what lets the program trust the premium. The program
// still checks everything it can on its own: the buyer, expiry, caps, that
// the live Pyth price is safely away from the trigger, and that the vault
// can back the payout.
import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import { randomBytes } from "node:crypto";
import bs58 from "bs58";
import {
  ACCOUNT_DISC,
  POLICY_OWNER_OFFSET,
  POLICY_SIZE,
  POLICY_STATUS_OFFSET,
  PROGRAM_ID,
  SIDE_LONG,
  SIDE_SHORT,
  STATUS_ACTIVE,
  USDC_DECIMALS,
  configPda,
  decodeConfig,
  decodePolicy,
  fromPythUnits,
  quotePremium,
  quoteToJson,
  signQuote,
  toPythUnits,
  vaultPda,
  type Quote,
} from "@parachute/sdk";
import { HermesError, livePrice, pricing, quoteSigner, quoteTtlSecs, rpcUrl, volatility, walletLimits } from "@/lib/server";

export const runtime = "nodejs";

interface Body {
  buyer?: string;
  side: "long" | "short";
  triggerPrice: number;
  payoutUsd: number;
  durationSecs: number;
}

const ALLOWED_DURATIONS = new Set([3_600, 6 * 3_600, 24 * 3_600, 3 * 24 * 3_600]);

function bad(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

export async function POST(req: Request) {
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return bad("Invalid JSON");
  }
  // No buyer means a preview: an indicative price for visitors without a
  // wallet, returned unsigned so it can't be used to buy.
  const preview = body.buyer === undefined || body.buyer === null || body.buyer === "";
  let buyer = PublicKey.default;
  if (!preview) {
    try {
      buyer = new PublicKey(body.buyer as string);
    } catch {
      return bad("Invalid buyer address");
    }
  }
  if (body.side !== "long" && body.side !== "short") return bad("side must be long or short");
  if (!(body.triggerPrice > 0)) return bad("triggerPrice must be positive");
  if (!(body.payoutUsd >= 1)) return bad("Payout must be at least $1");
  if (!ALLOWED_DURATIONS.has(body.durationSecs)) return bad("Unsupported duration");

  const connection = new Connection(rpcUrl(), "confirmed");
  const [info, vault] = await connection.getMultipleAccountsInfo([configPda(), vaultPda()]);
  if (!info) return bad("Parachute is not initialized on this cluster", 503);
  const config = decodeConfig(info.data);
  if (config.paused) return bad("New cover is paused", 503);
  const maxPayoutUsd = Number(config.maxPayout) / 10 ** USDC_DECIMALS;
  if (body.payoutUsd > maxPayoutUsd) return bad(`Payout is capped at $${maxPayoutUsd} per policy`);

  // The program refuses cover the vault can't back (liability at most a share
  // of assets). Say so up front instead of failing in the wallet.
  const assets = vault ? vault.data.readBigUInt64LE(64) : 0n;
  const capacity = (assets * BigInt(config.maxLiabilityBps)) / 10_000n - config.totalLiability;
  const capacityUsd = Math.max(0, Number(capacity) / 10 ** USDC_DECIMALS);
  if (body.payoutUsd > capacityUsd)
    return bad(
      capacityUsd >= 1
        ? `The vault can back at most $${Math.floor(capacityUsd)} more cover right now`
        : "The vault is fully committed right now. Try again when some cover ends.",
      409,
    );

  // No single wallet can take a large share of that capacity.
  if (!preview) {
    const limits = walletLimits();
    const open = (
      await connection.getProgramAccounts(PROGRAM_ID, {
        filters: [
          { dataSize: POLICY_SIZE },
          { memcmp: { offset: 0, bytes: bs58.encode(Buffer.from(ACCOUNT_DISC.Policy, "hex")) } },
          { memcmp: { offset: POLICY_OWNER_OFFSET, bytes: buyer.toBase58() } },
          { memcmp: { offset: POLICY_STATUS_OFFSET, bytes: bs58.encode([STATUS_ACTIVE]) } },
        ],
      })
    ).map((a) => decodePolicy(a.account.data));
    const openUsd = open.reduce((s, p) => s + Number(p.payout), 0) / 10 ** USDC_DECIMALS;
    if (open.length >= limits.maxOpenPolicies)
      return bad(`This wallet already has ${open.length} active covers, the most one wallet can hold`, 409);
    if (openUsd + body.payoutUsd > limits.maxOpenPayoutUsd)
      return bad(
        `One wallet can hold up to $${limits.maxOpenPayoutUsd} of active cover, and this one has $${openUsd.toFixed(0)}`,
        409,
      );
  }

  // Live Pyth price (Hermes, or its on-chain account as a fallback).
  let latest;
  try {
    latest = await livePrice(config.feedId);
  } catch (e) {
    return bad(`Price service error ${e instanceof HermesError ? e.status : "(unreachable)"}`, 502);
  }
  const parsed = latest.parsed?.[0]?.price;
  if (!parsed) return bad("No price available", 502);
  const expo: number = parsed.expo;
  const spot = fromPythUnits(BigInt(parsed.price), expo);

  const side = body.side === "long" ? SIDE_LONG : SIDE_SHORT;
  const minDistance = config.minDistanceBps / 10_000;
  if (side === SIDE_LONG && body.triggerPrice >= spot * (1 - minDistance))
    return bad(`For a long, the trigger must be at least ${config.minDistanceBps / 100}% below the price ($${spot.toFixed(2)})`);
  if (side === SIDE_SHORT && body.triggerPrice <= spot * (1 + minDistance))
    return bad(`For a short, the trigger must be at least ${config.minDistanceBps / 100}% above the price ($${spot.toFixed(2)})`);

  const vol = await volatility();
  let premium;
  try {
    premium = quotePremium(spot, body.triggerPrice, body.payoutUsd, body.durationSecs, { ...pricing(), annualVol: vol.annualVol });
  } catch (e) {
    return bad((e as Error).message);
  }

  if (preview) {
    return NextResponse.json({
      preview: true,
      spot,
      probability: premium.probability,
      fairUsd: premium.fairUsd,
      premiumUsd: premium.premiumUsd,
      floorUsd: premium.floorUsd,
      capacityUsd,
      vol,
    });
  }

  const now = Math.floor(Date.now() / 1000);
  const quote: Quote = {
    buyer,
    feedId: config.feedId,
    side,
    triggerPrice: toPythUnits(body.triggerPrice, expo),
    expo,
    payout: BigInt(Math.round(body.payoutUsd * 10 ** USDC_DECIMALS)),
    premium: BigInt(Math.round(premium.premiumUsd * 10 ** USDC_DECIMALS)),
    durationSecs: body.durationSecs,
    validUntil: BigInt(now + quoteTtlSecs()),
    nonce: randomBytes(8).readBigUInt64LE(),
  };
  const signer = quoteSigner();
  if (!signer.publicKey.equals(config.quoteSigner)) return bad("Server quote key does not match the on-chain quote signer", 500);
  const signature = signQuote(configPda(), quote, signer.secretKey);

  return NextResponse.json({
    quote: quoteToJson(quote),
    signature: Buffer.from(signature).toString("base64"),
    quoteSigner: signer.publicKey.toBase58(),
    spot,
    probability: premium.probability,
    fairUsd: premium.fairUsd,
    premiumUsd: premium.premiumUsd,
    floorUsd: premium.floorUsd,
    capacityUsd,
    vol,
  });
}
