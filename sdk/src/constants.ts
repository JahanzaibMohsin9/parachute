import { PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey("E7qgczEZw2PqkaKGxVRRoiysrcMW5dmVqScoYv3WFxJf");

/** Pyth Solana Receiver: owns every PriceUpdateV2 account. */
export const PYTH_RECEIVER_PROGRAM_ID = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

/** Pyth push oracle: its PDAs hold the prices Pyth's sponsors keep updated on-chain. */
export const PYTH_PUSH_ORACLE_PROGRAM_ID = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/** Pyth SOL/USD feed id (same on every chain). */
export const SOL_USD_FEED_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

export const USDC_MINT_MAINNET = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const USDC_DECIMALS = 6;

export const QUOTE_DOMAIN = new TextEncoder().encode("PARACHUTE_QUOTE_V1");
export const GRACE_SECS = 600;

export const SIDE_LONG = 0;
export const SIDE_SHORT = 1;
export type Side = typeof SIDE_LONG | typeof SIDE_SHORT;

export const STATUS_ACTIVE = 0;
export const STATUS_PAID = 1;
export const STATUS_EXPIRED = 2;
export const STATUS_LABEL = ["Active", "Paid", "Expired"] as const;

/** Anchor discriminators, checked in tests against the Rust program's own values. */
export const IX = {
  initialize: "afaf6d1f0d989bed",
  setConfig: "6c9e9aafd4623442",
  deposit: "f223c68952e1f2b6",
  withdraw: "b712469c946da122",
  buyCover: "2b3bea7bc71500a7",
  trigger: "d7aca124739d7493",
  expire: "f353cd3a39c9f792",
  closePolicy: "372af8e5de8a1afc",
} as const;

export const ACCOUNT_DISC = {
  Config: "9b0caae01efacc82",
  Policy: "de8707a3ebb12144",
  PriceUpdateV2: "22f123639d7ef4cd",
} as const;

export const CONFIG_SIZE = 188;
export const POLICY_SIZE = 143;
