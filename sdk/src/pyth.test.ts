import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PYTH_RECEIVER_PROGRAM_ID, SOL_USD_FEED_ID, encodePriceUpdateV2, type PriceMessage } from "./index.ts";
import { fetchOnChainPrices, sponsoredPriceAccount, waitForFreshOnChainPrice } from "./pyth.ts";

const now = () => Math.floor(Date.now() / 1000);
const message = (over: Partial<PriceMessage> = {}): PriceMessage => ({
  feedId: SOL_USD_FEED_ID,
  price: 5_703_347_980n,
  conf: 1_811_873n,
  exponent: -8,
  publishTime: BigInt(now() - 3),
  prevPublishTime: BigInt(now() - 4),
  emaPrice: 5_700_000_000n,
  emaConf: 1_800_000n,
  ...over,
});
const steady = sponsoredPriceAccount(SOL_USD_FEED_ID, 1);
const bursty = sponsoredPriceAccount(SOL_USD_FEED_ID, 0);
type Reads = Record<string, (Uint8Array | null)[]>;
/** A connection whose reads of each account return its items in turn, then repeat the last. */
const conn = (reads: Reads, owner: PublicKey = PYTH_RECEIVER_PROGRAM_ID) => {
  const n: Record<string, number> = {};
  return {
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      return keys.map((k) => {
        const id = k.toBase58();
        const list = reads[id] ?? [null];
        const data = list[Math.min((n[id] = (n[id] ?? -1) + 1), list.length - 1)];
        return data && { data: Buffer.from(data), owner, lamports: 1, executable: false };
      });
    },
  };
};
const at = (age: number, over: Partial<PriceMessage> = {}) => encodePriceUpdateV2(message({ publishTime: BigInt(now() - age), ...over }));

test("sponsored account address matches Pyth's published SOL/USD account", () => {
  const known = "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE";
  assert.equal(bursty.toBase58(), known);
  assert.equal(sponsoredPriceAccount("0x" + SOL_USD_FEED_ID).toBase58(), known);
});

test("on-chain prices: steady account first, stalled ones dropped", async () => {
  const both = await fetchOnChainPrices(conn({ [steady.toBase58()]: [at(30)], [bursty.toBase58()]: [at(2)] }), SOL_USD_FEED_ID);
  assert.deepEqual(both.map((p) => p.account.toBase58()), [steady.toBase58(), bursty.toBase58()]);
  assert.equal(both[0].price, 5_703_347_980n);
  assert.equal(both[0].expo, -8);
  const one = await fetchOnChainPrices(conn({ [steady.toBase58()]: [at(300)], [bursty.toBase58()]: [at(2)] }), SOL_USD_FEED_ID);
  assert.deepEqual(one.map((p) => p.account.toBase58()), [bursty.toBase58()]);
});

test("on-chain prices the program would refuse are never used", async () => {
  const id = steady.toBase58();
  const none = /No verified Pyth price/;
  await assert.rejects(fetchOnChainPrices(conn({}), SOL_USD_FEED_ID), none);
  await assert.rejects(fetchOnChainPrices(conn({ [id]: [encodePriceUpdateV2(message(), { fullyVerified: false })] }), SOL_USD_FEED_ID), none);
  await assert.rejects(fetchOnChainPrices(conn({ [id]: [at(1, { feedId: "ab".repeat(32) })] }), SOL_USD_FEED_ID), none);
  await assert.rejects(fetchOnChainPrices(conn({ [id]: [at(1)] }, Keypair.generate().publicKey), SOL_USD_FEED_ID), none);
});

test("waiting for a fresh on-chain price", async () => {
  const opts = { pollMs: 1, timeoutMs: 60 };
  const wait = (...reads: Uint8Array[]) => waitForFreshOnChainPrice(conn({ [steady.toBase58()]: reads }), steady, SOL_USD_FEED_ID, opts);
  await wait(at(3)); // already young: no wait
  // Old at first, then updated (a new update counts even if this clock is off).
  assert.equal((await wait(at(40), at(40), at(15, { price: 1n }))).price, 1n);
  // Never updated: gives up instead of sending a purchase that would fail.
  await assert.rejects(wait(at(40)), /hasn't updated/);
});
