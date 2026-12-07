// Server-only helpers: the quote signer key and pricing settings.
import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import { DEFAULT_PRICING, type PricingParams } from "@parachute/sdk";

function loadKeypair(jsonEnv: string | undefined, pathEnv: string | undefined): Keypair | null {
  const raw = jsonEnv?.trim()
    ? jsonEnv
    : pathEnv
      ? readFileSync(path.resolve(/*turbopackIgnore: true*/ process.cwd(), pathEnv), "utf8")
      : null;
  if (!raw) return null;
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}

let signer: Keypair | null | undefined;
export function quoteSigner(): Keypair {
  if (signer === undefined) signer = loadKeypair(process.env.QUOTE_SIGNER_SECRET, process.env.QUOTE_SIGNER_KEYPAIR_PATH);
  if (!signer) throw new Error("Quote signer is not configured (QUOTE_SIGNER_SECRET or QUOTE_SIGNER_KEYPAIR_PATH)");
  return signer;
}

export function faucetAuthority(): Keypair | null {
  if (process.env.NEXT_PUBLIC_CLUSTER !== "devnet") return null;
  return loadKeypair(process.env.FAUCET_MINT_AUTHORITY_SECRET, process.env.FAUCET_MINT_AUTHORITY_PATH);
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export function pricing(): PricingParams {
  return {
    annualVol: num(process.env.PRICING_ANNUAL_VOL, DEFAULT_PRICING.annualVol),
    loadBps: num(process.env.PRICING_LOAD_BPS, DEFAULT_PRICING.loadBps),
    minPremiumUsd: num(process.env.PRICING_MIN_PREMIUM_USD, DEFAULT_PRICING.minPremiumUsd),
    minPremiumBps: num(process.env.PRICING_MIN_PREMIUM_BPS, DEFAULT_PRICING.minPremiumBps),
    maxProbability: num(process.env.PRICING_MAX_PROBABILITY, DEFAULT_PRICING.maxProbability),
  };
}

/** Caps on one wallet's active cover, so no single buyer can fill the vault's liability cap. */
export const walletLimits = () => ({
  maxOpenPolicies: num(process.env.WALLET_MAX_OPEN_POLICIES, 5),
  maxOpenPayoutUsd: num(process.env.WALLET_MAX_OPEN_PAYOUT_USD, 300),
});

export const quoteTtlSecs =() => num(process.env.QUOTE_TTL_SECS, 75);
export const hermesUrl = () => process.env.HERMES_URL ?? "https://hermes.pyth.network";
/** Hermes needs an API key (Bearer) since Pyth's Aug 2026 upgrade. Never sent to the browser. */
export const hermesHeaders = (): Record<string, string> =>
  process.env.HERMES_API_KEY ? { Authorization: `Bearer ${process.env.HERMES_API_KEY}` } : {};
export const rpcUrl = () => process.env.NEXT_PUBLIC_RPC_URL ?? "https://api.devnet.solana.com";

export interface HermesLatest {
  parsed: { id: string; price: { price: string; conf: string; expo: number; publish_time: number } }[];
  binary: { encoding: string; data: string[] };
}

export class HermesError extends Error {
  constructor(public status: number) {
    super(`Hermes ${status}`);
  }
}

const latestCache = new Map<string, { at: number; value?: HermesLatest; pending?: Promise<HermesLatest> }>();

/**
 * Hermes' latest signed update for a feed. Every request in the same second,
 * and every request while a fetch is in flight, shares one Hermes call, so the
 * number of open tabs doesn't multiply the load on the API key. (Pyth
 * publishes about every 400ms, and buy_cover accepts prices up to 20s old.)
 */
export async function latestHermes(feedId: string): Promise<HermesLatest> {
  const feed = feedId.replace(/^0x/, "").toLowerCase();
  const hit = latestCache.get(feed);
  if (hit?.value && Date.now() - hit.at < 1_000) return hit.value;
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const r = await fetch(`${hermesUrl()}/v2/updates/price/latest?ids[]=${feed}&parsed=true&encoding=base64`, {
      headers: hermesHeaders(),
      cache: "no-store",
    });
    if (!r.ok) throw new HermesError(r.status);
    return (await r.json()) as HermesLatest;
  })();
  latestCache.set(feed, { at: hit?.at ?? 0, value: hit?.value, pending });
  try {
    const value = await pending;
    latestCache.set(feed, { at: Date.now(), value });
    return value;
  } catch (e) {
    latestCache.set(feed, { at: hit?.at ?? 0, value: hit?.value });
    throw e;
  }
}
