// Premium for a one-touch payout, using the reflection principle.
//
// Model log-price as driftless Brownian motion with volatility sigma.
// The chance it touches a level at log-distance x within time T is
//   P(touch) = 2 * N(-|x| / (sigma * sqrt(T)))
// Pyth updates about every 400ms, so treating monitoring as continuous is fair.

const SECONDS_PER_YEAR = 365 * 24 * 3600;

/** Standard normal CDF (Abramowitz-Stegun 7.1.26, error < 1.5e-7). */
export function normCdf(z: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

export function touchProbability(spot: number, trigger: number, annualVol: number, durationSecs: number): number {
  if (!(spot > 0 && trigger > 0 && annualVol > 0 && durationSecs > 0)) throw new RangeError("bad pricing input");
  const x = Math.abs(Math.log(trigger / spot));
  const sd = annualVol * Math.sqrt(durationSecs / SECONDS_PER_YEAR);
  return Math.min(1, 2 * normCdf(-x / sd));
}

/**
 * Annualized volatility from evenly spaced prices (sample standard deviation
 * of log returns, scaled by sqrt(periods per year)). Null with fewer than 3 prices.
 */
export function realizedVol(prices: number[], periodSecs: number): number | null {
  const p = prices.filter((x) => x > 0);
  if (p.length < 3) return null;
  const r = p.slice(1).map((x, i) => Math.log(x / p[i]));
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const variance = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(variance * (SECONDS_PER_YEAR / periodSecs));
}

export interface PricingParams {
  annualVol: number; // e.g. 0.8 for 80%
  loadBps: number; // underwriter margin on top of fair value, e.g. 2500 = +25%
  minPremiumUsd: number; // floor per policy, in dollars
  /** Floor as a share of the payout, so far-away cover can't tie up the vault for pennies. 100 = 1%. */
  minPremiumBps: number;
  maxProbability: number; // refuse to sell cover more likely than this to pay
}

export const DEFAULT_PRICING: PricingParams = {
  annualVol: 0.8,
  loadBps: 2500,
  minPremiumUsd: 0.25,
  minPremiumBps: 100,
  maxProbability: 0.5,
};

export interface PremiumQuote {
  probability: number;
  fairUsd: number;
  /** The minimum premium for this payout; the premium is never below it. */
  floorUsd: number;
  premiumUsd: number;
}

export function quotePremium(
  spot: number,
  trigger: number,
  payoutUsd: number,
  durationSecs: number,
  p: PricingParams = DEFAULT_PRICING,
): PremiumQuote {
  const probability = touchProbability(spot, trigger, p.annualVol, durationSecs);
  if (probability > p.maxProbability) {
    throw new RangeError(
      `This trigger is too close to cover: a ${(probability * 100).toFixed(0)}% chance SOL touches it in the window (the limit is ${p.maxProbability * 100}%). Try a trigger further away or a shorter window.`,
    );
  }
  const fairUsd = payoutUsd * probability;
  const floorUsd = Math.max(p.minPremiumUsd, (payoutUsd * p.minPremiumBps) / 10_000);
  const premiumUsd = Math.max(floorUsd, fairUsd * (1 + p.loadBps / 10_000));
  return { probability, fairUsd, floorUsd, premiumUsd: Math.ceil(premiumUsd * 100) / 100 };
}

/**
 * Rough liquidation price for an isolated perp position (ignores fees and funding).
 *
 * The position is liquidated when the loss eats the initial margin (1/leverage)
 * down to the maintenance margin. Venues keep maintenance below initial margin,
 * so at high leverage the maintenance rate is capped at half the initial margin;
 * the estimate never lands on the wrong side of the entry.
 */
export function estimateLiquidationPrice(
  entry: number,
  leverage: number,
  side: "long" | "short",
  maintenanceMarginRate = 0.025,
): number {
  if (!(entry > 0 && leverage >= 1)) throw new RangeError("bad position input");
  const initial = 1 / leverage;
  const move = initial - Math.min(maintenanceMarginRate, initial / 2);
  return side === "long" ? entry * (1 - move) : entry * (1 + move);
}

/** Convert a float price to Pyth integer units for a given exponent (e.g. -8). */
export const toPythUnits = (price: number, expo: number): bigint => BigInt(Math.round(price * 10 ** -expo));
export const fromPythUnits = (v: bigint, expo: number): number => Number(v) * 10 ** expo;
