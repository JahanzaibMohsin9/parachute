export const CLUSTER = (process.env.NEXT_PUBLIC_CLUSTER ?? "devnet") as "devnet" | "mainnet-beta";
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL ?? "https://api.devnet.solana.com";
/** Prices come through our own server route, which holds the Hermes API key. */
export const priceUrl = (feedId: string, withUpdate = false) =>
  `/api/price?feed=${feedId}${withUpdate ? "&update=1" : ""}`;

export const explorerTx = (sig: string) =>
  `https://explorer.solana.com/tx/${sig}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;
export const explorerAddr = (a: string) =>
  `https://explorer.solana.com/address/${a}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;

export const usd = (n: number, digits = 2) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });
export const pct = (n: number, digits = 1) => `${(n * 100).toFixed(digits)}%`;
