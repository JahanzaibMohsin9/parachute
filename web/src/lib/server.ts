// Server-only helpers: the quote signer key and pricing settings.
import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Connection, Keypair } from "@solana/web3.js";
import { DEFAULT_PRICING, realizedVol, type PricingParams } from "@parachute/sdk";
import { fetchOnChainPrices } from "@parachute/sdk/pyth";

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

export interface VolEstimate {
  /** The volatility quotes use: the floor, or realized volatility if higher. */
  annualVol: number;
  floor: number;
  realized24h: number | null;
  realized7d: number | null;
}

const VOL_TTL_MS = 15 * 60_000;
let volCache: { at: number; value: VolEstimate } | null = null;
let volPending: Promise<VolEstimate> | null = null;

/**
 * Annualized SOL volatility for pricing: the higher of the configured floor
 * (PRICING_ANNUAL_VOL, 80% by default) and SOL's realized volatility over the
 * last 24 hours and 7 days, from public hourly SOL-USD candles (Pyth has no
 * candle API). Cached for 15 minutes; if the candles can't be fetched, the
 * floor alone is used. Capped at 300%.
 */
export async function volatility(): Promise<VolEstimate> {
  const floor = pricing().annualVol;
  if (volCache && Date.now() - volCache.at < VOL_TTL_MS) return volCache.value;
  if (volPending) return volPending;
  volPending = (async () => {
    let realized24h: number | null = null;
    let realized7d: number | null = null;
    try {
      const r = await fetch(process.env.VOL_CANDLES_URL ?? "https://api.exchange.coinbase.com/products/SOL-USD/candles?granularity=3600", {
        headers: { "user-agent": "parachute-pricing" },
        signal: AbortSignal.timeout(5_000),
        cache: "no-store",
      });
      if (r.ok) {
        // [time, low, high, open, close, volume], newest first.
        const rows = (await r.json()) as number[][];
        const closes = rows.sort((a, b) => a[0] - b[0]).map((x) => x[4]);
        realized24h = realizedVol(closes.slice(-25), 3_600);
        realized7d = realizedVol(closes.slice(-169), 3_600);
      }
    } catch {
      /* fall back to the floor */
    }
    const annualVol = Math.min(3, Math.max(floor, realized24h ?? 0, realized7d ?? 0));
    const value = { annualVol, floor, realized24h, realized7d };
    volCache = { at: Date.now(), value };
    return value;
  })().finally(() => (volPending = null));
  return volPending;
}

export const quoteTtlSecs = () => num(process.env.QUOTE_TTL_SECS, 75);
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

/** A live price: Hermes' shape, plus where it came from. With "onchain" there is no update to post. */
export interface LivePriceResponse extends HermesLatest {
  source: "hermes" | "onchain";
}

/** A sponsored on-chain price older than this is treated as an outage. */
const MAX_ONCHAIN_AGE_SECS = 120;
let hermesDeniedUntil = 0;
let onChainCache: { feed: string; at: number; value: Promise<LivePriceResponse> } | null = null;

/**
 * The live price from Hermes, or from Pyth's sponsored on-chain account when
 * Hermes can't serve it (no key, a plan without this feed, an outage). After a
 * 401/403 Hermes is tried again every 5 minutes, so access that comes back is
 * picked up without a deploy.
 */
export async function livePrice(feedId: string): Promise<LivePriceResponse> {
  let hermesErr: unknown;
  if (Date.now() >= hermesDeniedUntil) {
    try {
      return { ...(await latestHermes(feedId)), source: "hermes" };
    } catch (e) {
      hermesErr = e;
      if (e instanceof HermesError && (e.status === 401 || e.status === 403)) hermesDeniedUntil = Date.now() + 300_000;
    }
  }
  const feed = feedId.replace(/^0x/, "").toLowerCase();
  if (!onChainCache || onChainCache.feed !== feed || Date.now() - onChainCache.at > 2_000) {
    const value = fetchOnChainPrices(new Connection(rpcUrl(), "confirmed"), feed).then((all): LivePriceResponse => {
      const p = all.reduce((a, b) => (b.publishTime > a.publishTime ? b : a));
      if (Date.now() / 1000 - p.publishTime > MAX_ONCHAIN_AGE_SECS) throw new Error("Pyth's on-chain price is out of date");
      return {
        source: "onchain",
        parsed: [{ id: feed, price: { price: p.price.toString(), conf: p.conf.toString(), expo: p.expo, publish_time: p.publishTime } }],
        binary: { encoding: "base64", data: [] },
      };
    });
    onChainCache = { feed, at: Date.now(), value };
    value.catch(() => (onChainCache = null));
  }
  try {
    return await onChainCache.value;
  } catch (e) {
    throw hermesErr ?? e;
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
