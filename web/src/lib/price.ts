import type { Connection } from "@solana/web3.js";
import { fetchOnChainPrices, type PriceSource } from "@parachute/sdk/pyth";
import { priceUrl } from "./env";

export interface ProvablePrice {
  price: bigint;
  /** How a transaction proves this price to the program. */
  source: PriceSource;
}

/** The live price in every form a transaction could use, best for a purchase first. */
export async function provablePrices(connection: Connection, feedId: string): Promise<ProvablePrice[]> {
  const r = await fetch(priceUrl(feedId, true), { cache: "no-store" });
  const j = await r.json();
  const price = j.parsed?.[0]?.price?.price;
  const updateData: string | undefined = j.binary?.data?.[0];
  if (price !== undefined && updateData) return [{ price: BigInt(price), source: { updateData } }];
  if (j.source !== "onchain") throw new Error("The price service didn't return a verified price. Try again.");
  return (await fetchOnChainPrices(connection, feedId)).map((p) => ({ price: p.price, source: { priceUpdate: p.account } }));
}
