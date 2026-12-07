import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import nacl from "tweetnacl";
import {
  ACCOUNT_DISC,
  EVENT_DISC,
  PROGRAM_ID,
  eventsFromLogs,
  IX,
  bytesToHex,
  decodePriceUpdateV2,
  encodePriceUpdateV2,
  estimateLiquidationPrice,
  realizedVol,
  quoteFromJson,
  quoteMessage,
  quotePremium,
  quoteToJson,
  signQuote,
  toPythUnits,
  touchProbability,
  type Quote,
} from "./index.ts";

const sha8 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

test("instruction discriminators match Anchor's sha256('global:<name>')", () => {
  const names: Record<keyof typeof IX, string> = {
    initialize: "initialize",
    setConfig: "set_config",
    deposit: "deposit",
    withdraw: "withdraw",
    buyCover: "buy_cover",
    trigger: "trigger",
    expire: "expire",
    closePolicy: "close_policy",
  };
  for (const [k, n] of Object.entries(names)) assert.equal(IX[k as keyof typeof IX], sha8(`global:${n}`), n);
  for (const [k, v] of Object.entries(ACCOUNT_DISC)) assert.equal(v, sha8(`account:${k}`), k);
});

const vectorQuote: Quote = {
  buyer: new PublicKey(new Uint8Array(32).fill(7)),
  feedId: "ef".repeat(32),
  side: 1,
  triggerPrice: -12_345_678_901n,
  expo: -8,
  payout: 50_000_000n,
  premium: 3_250_000n,
  durationSecs: 86_400,
  validUntil: 1_765_000_000n,
  nonce: 0xdeadbeefcafen,
};

test("quote message is byte-identical to the Rust program's", () => {
  // Printed by `cargo test dump_quote_message -- --nocapture`.
  const rust =
    "5041524143485554455f51554f54455f563103030303030303030303030303030303030303030303030303030303030303030707070707070707070707070707070707070707070707070707070707070707efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef01cbe32320fdfffffff8ffffff80f0fa020000000050973100000000008051010040c3336900000000fecaefbeadde0000";
  const config = new PublicKey(new Uint8Array(32).fill(3));
  assert.equal(bytesToHex(quoteMessage(config, vectorQuote)), rust);
});

test("quote signature verifies and survives a JSON round trip", () => {
  const signer = Keypair.generate();
  const config = Keypair.generate().publicKey;
  const sig = signQuote(config, vectorQuote, signer.secretKey);
  const back = quoteFromJson(JSON.parse(JSON.stringify(quoteToJson(vectorQuote))));
  assert.deepEqual(back, vectorQuote);
  assert.ok(nacl.sign.detached.verify(quoteMessage(config, back), sig, signer.publicKey.toBytes()));
});

test("PriceUpdateV2 encode/decode round trip", () => {
  const m = {
    feedId: "ef".repeat(32),
    price: 15_012_345_678n,
    conf: 1_000_000n,
    exponent: -8,
    publishTime: 1_765_000_000n,
    prevPublishTime: 1_764_999_999n,
    emaPrice: 15_000_000_000n,
    emaConf: 900_000n,
  };
  const d = decodePriceUpdateV2(encodePriceUpdateV2(m));
  assert.equal(d.fullyVerified, true);
  assert.deepEqual(d.message, m);
  assert.equal(decodePriceUpdateV2(encodePriceUpdateV2(m, { fullyVerified: false })).fullyVerified, false);
});

test("touch probability behaves", () => {
  // Same distance, longer window, more likely.
  assert.ok(touchProbability(150, 135, 0.8, 86_400) > touchProbability(150, 135, 0.8, 3_600));
  // Closer trigger, more likely.
  assert.ok(touchProbability(150, 145, 0.8, 86_400) > touchProbability(150, 135, 0.8, 86_400));
  // Up and down are symmetric in log space.
  const down = touchProbability(100, 90, 0.8, 86_400);
  const up = touchProbability(100, 100 / 0.9, 0.8, 86_400);
  assert.ok(Math.abs(down - up) < 1e-9);
  // A 10% move in 24h at 80% vol: roughly 2 * N(-2.5) ~ 1.3%.
  assert.ok(down > 0.005 && down < 0.03, `got ${down}`);
});

test("premium adds the load, respects the floor, refuses near triggers", () => {
  const params = { annualVol: 0.8, loadBps: 2500, minPremiumUsd: 0.25, minPremiumBps: 100, maxProbability: 0.5 };
  const q = quotePremium(150, 135, 100, 86_400, params);
  assert.ok(q.premiumUsd >= q.fairUsd * 1.25 - 0.01);
  assert.ok(q.premiumUsd >= 0.25);
  assert.throws(() => quotePremium(150, 149.9, 100, 86_400));
  // Far-away cover costs at least 1% of the payout, not a flat 25 cents.
  assert.equal(quotePremium(150, 30, 100, 3_600, params).premiumUsd, 1);
  assert.equal(quotePremium(150, 30, 10, 3_600, params).premiumUsd, 0.25);
});

test("liquidation estimate and Pyth units", () => {
  assert.ok(Math.abs(estimateLiquidationPrice(150, 10, "long") - 150 * (1 - 0.075)) < 1e-9);
  assert.ok(Math.abs(estimateLiquidationPrice(150, 10, "short") - 150 * (1 + 0.075)) < 1e-9);
  // High leverage stays on the right side of the entry (maintenance capped at half the initial margin).
  for (const lev of [20, 40, 50, 100]) {
    const long = estimateLiquidationPrice(150, lev, "long");
    const short = estimateLiquidationPrice(150, lev, "short");
    assert.ok(long < 150 && long > 150 * (1 - 1 / lev), `long ${lev}x: ${long}`);
    assert.ok(short > 150 && short < 150 * (1 + 1 / lev), `short ${lev}x: ${short}`);
  }
  assert.ok(estimateLiquidationPrice(150, 50, "long") < estimateLiquidationPrice(150, 100, "long"));
  assert.equal(toPythUnits(150.12345678, -8), 15_012_345_678n);
});

test("event discriminators match Anchor's sha256('event:<name>') and decode from logs", () => {
  for (const [k, v] of Object.entries(EVENT_DISC)) assert.equal(v, sha8(`event:${k}`), k);
  const policy = PublicKey.unique();
  const owner = PublicKey.unique();
  const data = Buffer.concat([
    Buffer.from(EVENT_DISC.CoverPaid, "hex"),
    policy.toBuffer(),
    owner.toBuffer(),
    Buffer.from(new BigUint64Array([10_000_000n]).buffer),
    Buffer.from(new BigInt64Array([6_150_910_000n]).buffer),
    Buffer.from(new BigInt64Array([1_796_600_000n]).buffer),
  ]);
  const id = PROGRAM_ID.toBase58();
  const line = `Program data: ${data.toString("base64")}`;
  const logs = [`Program ${id} invoke [1]`, line, `Program ${id} success`, "Program Other111 invoke [1]", line, "Program Other111 success"];
  const evs = eventsFromLogs(logs);
  assert.equal(evs.length, 1, "only data printed by Parachute counts");
  const ev = evs[0];
  assert.ok(ev.name === "CoverPaid" && ev.policy.equals(policy) && ev.payout === 10_000_000n && ev.price === 6_150_910_000n);
});

test("realized volatility annualizes log returns", () => {
  // Alternating +1% / -1% hourly moves: per-hour sd ~1%, annualized ~ 0.01 * sqrt(8760) ~ 93.6%.
  const prices = [100];
  for (let i = 0; i < 48; i++) prices.push(prices[i] * (i % 2 ? 0.99 : 1.01));
  const v = realizedVol(prices, 3_600)!;
  assert.ok(v > 0.9 && v < 0.97, `got ${v}`);
  assert.equal(realizedVol([100, 100, 100], 3_600), 0);
  assert.equal(realizedVol([100, 101], 3_600), null);
});
