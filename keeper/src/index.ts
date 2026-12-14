// Parachute keeper.
//
// Streams the SOL/USD price from Pyth Hermes. When a price touches an active
// policy's trigger inside its window, it posts that exact signed update on-chain
// and calls `trigger`, which pays the policy owner. It also expires finished
// policies so their liability is released.
//
// Anyone can run this: triggering is permissionless and the payout always goes
// to the policy owner. The keeper only pays transaction fees.
//
// If the keeper was down or its stream dropped, it backfills the gap from Pyth
// Benchmarks (a signed update for every second, 61 seconds per request), so a
// wick it didn't see live still pays, as long as the cover's grace period
// hasn't ended.
//
// It also watches Pyth's sponsored on-chain price accounts, which need no API
// key: in streaming mode when the Hermes stream is silent, and in sweep mode for
// KEEPER_WATCH_SECS. Those accounts are refreshed every few tens of seconds, so a
// wick shorter than that can only be caught through Hermes or Benchmarks.
//
// Two modes:
// - streaming (default): runs continuously and pays a touch within seconds;
// - sweep (KEEPER_ONCE=1): checks every second since the last sweep, pays any
//   touch, expires finished cover, saves where it got to and exits. Run it on
//   a schedule (see .github/workflows/keeper.yml) where nothing can stay up.
//   A second it couldn't check, or a payout that failed, is checked again by
//   the next sweep.
//
// Env: RPC_URL, KEEPER_KEYPAIR (path to a JSON secret key), HERMES_URL,
//      HERMES_API_KEY (also used for Benchmarks), BENCHMARKS_URL, PRIORITY_MICROLAMPORTS,
//      DRY_RUN=1, KEEPER_STATE (default .keeper-state.json), BACKFILL_MAX_SECS (default 3600),
//      KEEPER_ONCE=1, KEEPER_WATCH_SECS (sweep mode, default 0)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import path from "node:path";
import { Connection,
  Keypair,
  PublicKey,
  Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  ACCOUNT_DISC,
  GRACE_SECS,
  POLICY_SIZE,
  POLICY_STATUS_OFFSET,
  PROGRAM_ID,
  STATUS_ACTIVE,
  configPda,
  decodeConfig,
  decodePolicy,
  expireIx,
  fromPythUnits,
  type PolicyAccount,
} from "@parachute/sdk";
import { buildTriggerTxs, fetchOnChainPrices, hermes, signAndSendInOrder, type PriceSource, type SignerWallet } from "@parachute/sdk/pyth";
import bs58 from "bs58";

const RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const HERMES_URL = process.env.HERMES_URL ?? "https://hermes.pyth.network";
const BENCHMARKS_URL = process.env.BENCHMARKS_URL ?? "https://benchmarks.pyth.network";
const DRY_RUN = process.env.DRY_RUN === "1";
const PRIORITY = Number(process.env.PRIORITY_MICROLAMPORTS ?? 50_000);
// `npm run keeper` runs inside keeper/, so resolve paths from where npm was invoked.
const fromCaller = (p: string) => path.resolve(process.env.INIT_CWD ?? process.cwd(), p);
const STATE_PATH = fromCaller(process.env.KEEPER_STATE ?? ".keeper-state.json");
const BACKFILL_MAX_SECS = Number(process.env.BACKFILL_MAX_SECS ?? 3_600);
const ONCE = process.env.KEEPER_ONCE === "1";
const WATCH_SECS = Number(process.env.KEEPER_WATCH_SECS ?? 0);

const keypairPath = process.env.KEEPER_KEYPAIR;
if (!keypairPath) throw new Error("Set KEEPER_KEYPAIR to a JSON secret key file");
const keypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(fromCaller(keypairPath), "utf8"))));

const wallet: SignerWallet = {
  publicKey: keypair.publicKey,
  async signTransaction(tx) {
    tx.sign([keypair]);
    return tx;
  },
  async signAllTransactions(txs) {
    for (const tx of txs) tx.sign([keypair]);
    return txs;
  },
};

// A small keep-alive pool. Public RPCs cap new connections per IP ("Connection
// rate limits exceeded"), so one socket per request is out; idle sockets close
// after 30s so a network blip can't leave the keeper reusing dead ones, and
// several failed refreshes in a row replace the pool (see main).
const makeConnection = () => {
  const opts = { keepAlive: true, maxSockets: 4, timeout: 30_000 };
  const httpAgent = RPC_URL.startsWith("https:") ? new HttpsAgent(opts) : new HttpAgent(opts);
  return new Connection(RPC_URL, { commitment: "confirmed", httpAgent });
};
let connection = makeConnection();
let refreshFailures = 0;
const why = (e: unknown) => {
  const err = e as Error & { cause?: { message?: string; code?: string } };
  return [err.message, err.cause?.code, err.cause?.message].filter(Boolean).join(" / ");
};
const client = hermes(HERMES_URL, process.env.HERMES_API_KEY);
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

let usdcMint: PublicKey;
let feedId: string;
const active = new Map<string, PolicyAccount>();
const inFlight = new Set<string>();
/** Backoff after a failed trigger, so a struggling RPC isn't hit on every price tick. */
const retry = new Map<string, { at: number; failures: number }>();
/** Triggers in progress, so a sweep can wait for them before it exits. */
const pending = new Set<Promise<void>>();
/** Sweep mode: the earliest second that still needs checking next time (a failed payout or an unreadable window). */
let recheckFrom: number | null = null;
const needRecheck = (t: number) => (recheckFrom = recheckFrom === null ? t : Math.min(recheckFrom, t));
/** Latest Pyth publish time this keeper has checked policies against. */
let lastSeen = existsSync(STATE_PATH) ? Number(JSON.parse(readFileSync(STATE_PATH, "utf8")).lastSeen ?? 0) : 0;
const saveState = () => {
  try {
    writeFileSync(STATE_PATH, JSON.stringify({ lastSeen }));
  } catch (e) {
    log("could not save state:", (e as Error).message);
  }
};

async function loadConfig() {
  const info = await connection.getAccountInfo(configPda());
  if (!info) throw new Error(`Parachute config not found for program ${PROGRAM_ID.toBase58()} on ${RPC_URL}`);
  const c = decodeConfig(info.data);
  usdcMint = c.usdcMint;
  feedId = c.feedId;
  log(`config: feed ${feedId.slice(0, 8)}…, USDC ${usdcMint.toBase58()}, liability ${c.totalLiability}`);
}

async function refreshPolicies() {
  const accounts = await connection.getProgramAccounts(PROGRAM_ID, {
    filters: [
      { dataSize: POLICY_SIZE },
      { memcmp: { offset: 0, bytes: bs58.encode(Buffer.from(ACCOUNT_DISC.Policy, "hex")) } },
      { memcmp: { offset: POLICY_STATUS_OFFSET, bytes: bs58.encode(Uint8Array.of(STATUS_ACTIVE)) } },
    ],
  });
  active.clear();
  for (const a of accounts) active.set(a.pubkey.toBase58(), decodePolicy(a.account.data));
}

const touched = (p: PolicyAccount, price: bigint) =>
  p.side === 0 ? price <= p.triggerPrice : price >= p.triggerPrice;

async function trigger(key: string, p: PolicyAccount, source: PriceSource, price: bigint, publishTime: number) {
  inFlight.add(key);
  const human = fromPythUnits(price, p.expo).toFixed(4);
  log(`TOUCH ${key.slice(0, 8)}…: price ${human} at ${publishTime} vs trigger ${fromPythUnits(p.triggerPrice, p.expo)}`);
  if (DRY_RUN) return;
  try {
    const ownerUsdc = getAssociatedTokenAddressSync(usdcMint, p.owner, true);
    const txs = await buildTriggerTxs({
      connection,
      wallet,
      ...source,
      feedId,
      policy: new PublicKey(key),
      policyOwner: p.owner,
      usdcMint,
      ownerUsdc,
      priorityMicroLamports: PRIORITY,
    });
    const sigs = await signAndSendInOrder(connection, wallet, txs, (label, sig) => log(`  ${label}: ${sig}`));
    log(`PAID ${key.slice(0, 8)}… (${sigs.length} txs)`);
    active.delete(key);
    retry.delete(key);
  } catch (e) {
    // Retry on a later touching update: after 5s, 10s, 20s ... up to a minute.
    const failures = (retry.get(key)?.failures ?? 0) + 1;
    const waitMs = Math.min(60_000, 5_000 * 2 ** (failures - 1));
    retry.set(key, { at: Date.now() + waitMs, failures });
    log(`trigger failed for ${key} (retry in ${waitMs / 1000}s):`, why(e));
    inFlight.delete(key);
    needRecheck(publishTime);
  }
}

async function expireFinished() {
  const now = Math.floor(Date.now() / 1000);
  for (const [key, p] of active) {
    if (now <= p.expiryTs + GRACE_SECS || inFlight.has(key)) continue;
    inFlight.add(key);
    try {
      if (!DRY_RUN) {
        const tx = new Transaction().add(expireIx(new PublicKey(key)));
        tx.feePayer = keypair.publicKey;
        tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
        tx.sign(keypair);
        const sig = await connection.sendRawTransaction(tx.serialize());
        await connection.confirmTransaction(sig, "confirmed");
        log(`EXPIRED ${key.slice(0, 8)}… ${sig}`);
      }
      active.delete(key);
    } catch (e) {
      log(`expire failed for ${key}:`, (e as Error).message);
    } finally {
      inFlight.delete(key);
    }
  }
}

/** The program only pays on a price whose confidence interval is within 5% of it (TRIGGER_MAX_CONF_BPS). */
const confOk = (price: bigint, conf: bigint) => price > 0n && conf * 10_000n <= price * 500n;

function onPrice(price: bigint, conf: bigint, publishTime: number, updateData: string) {
  if (publishTime > lastSeen) lastSeen = publishTime;
  checkPrice(price, conf, publishTime, { updateData });
}

function checkPrice(price: bigint, conf: bigint, publishTime: number, source: PriceSource) {
  if (!confOk(price, conf)) return; // would fail with LowConfidence: wait for the next price
  for (const [key, p] of active) {
    if (inFlight.has(key) || (retry.get(key)?.at ?? 0) > Date.now()) continue;
    if (publishTime < p.startTs || publishTime > p.expiryTs) continue;
    if (touched(p, price)) {
      const t = trigger(key, p, source, price, publishTime);
      pending.add(t);
      void t.finally(() => pending.delete(t));
    }
  }
}

/**
 * One look at Pyth's on-chain accounts. It doesn't move `lastSeen`: it samples
 * the price rather than covering every second, so those seconds still need a
 * Benchmarks check when that is available.
 */
async function checkOnChain() {
  if (active.size === 0) return;
  for (const p of await fetchOnChainPrices(connection, feedId)) checkPrice(p.price, p.conf, p.publishTime, { priceUpdate: p.account });
}

/**
 * Check every second of a gap against the active policies, using Pyth
 * Benchmarks: one request returns the signed update for each second of a
 * 60-second window, ready to post on-chain. (Hermes' per-second history
 * endpoint allows about 10 requests a minute, far too few to scan a gap.)
 */
async function backfill(from: number, to: number) {
  const now = Math.floor(Date.now() / 1000);
  from = Math.max(from, now - BACKFILL_MAX_SECS);
  if (to < from || active.size === 0) return;
  // Only seconds that some active policy could still be paid for.
  const earliest = Math.min(...[...active.values()].map((p) => p.startTs));
  from = Math.max(from, earliest);
  if (to < from) return;
  log(`backfilling ${to - from + 1}s of prices (${from}..${to})`);
  const headers: Record<string, string> = process.env.HERMES_API_KEY ? { Authorization: `Bearer ${process.env.HERMES_API_KEY}` } : {};
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  let checked = 0;
  let missing = 0;
  let denied = false;
  // A window [t, t + 60] holds 61 seconds.
  for (let t = from; t <= to && !denied; t += 61) {
    const span = Math.max(1, Math.min(60, to - t));
    let done = false;
    for (let attempt = 1; attempt <= 8 && !done; attempt++) {
      try {
        const r = await fetch(`${BENCHMARKS_URL}/v1/updates/price/${t}/${span}?ids=${feedId}&parsed=true&encoding=base64`, {
          headers,
          signal: AbortSignal.timeout(20_000),
        });
        if (r.status === 404) {
          missing += span + 1; // nothing published in this window
          done = true;
          break;
        }
        if (r.status === 401 || r.status === 403) {
          // No access to this feed: retrying won't help. Leave these seconds for a later sweep.
          log(`Benchmarks ${r.status}: ${(await r.text()).slice(0, 160)}`);
          denied = true;
          break;
        }
        if (!r.ok) {
          const retryAfter = Number(r.headers.get("retry-after")) || 0;
          throw Object.assign(new Error(`Benchmarks ${r.status}`), { retryAfter });
        }
        const updates = (await r.json()) as { binary: { data: string[] }; parsed: { price: { price: string; conf: string; publish_time: number } }[] }[];
        for (const u of updates) {
          const p = u.parsed?.[0]?.price;
          if (p && p.publish_time >= from && p.publish_time <= to) {
            onPrice(BigInt(p.price), BigInt(p.conf), p.publish_time, u.binary.data[0]);
            checked++;
          }
        }
        done = true;
      } catch (e) {
        const retryAfter = (e as { retryAfter?: number }).retryAfter ?? 0;
        if (attempt === 8) log(`backfill ${t}..${t + span} gave up:`, why(e));
        else await sleep(Math.max(retryAfter * 1000, 500 * 2 ** attempt));
      }
    }
    if (!done) {
      missing += denied ? to - t + 1 : span + 1;
      needRecheck(t);
    }
    await sleep(250);
  }
  log(`backfill done: ${checked} prices checked${missing ? `, ${missing}s unavailable` : ""}`);
}

let lastStreamed = 0;

async function stream() {
  const es = await client.getPriceUpdatesStream([feedId], { encoding: "base64", parsed: true });
  log("streaming Hermes prices");
  let gapChecked = false;
  // A first run with no saved state checks the last BACKFILL_MAX_SECS.
  const resumeFrom = lastSeen || Math.floor(Date.now() / 1000) - BACKFILL_MAX_SECS;
  es.onmessage = (ev: MessageEvent) => {
    try {
      const d = JSON.parse(ev.data as string);
      const parsed = d.parsed?.[0];
      if (!parsed) return;
      const t: number = parsed.price.publish_time;
      lastStreamed = Date.now();
      // Cover the seconds missed while disconnected or offline.
      if (!gapChecked) {
        gapChecked = true;
        // Benchmarks trails live prices by a few seconds, so give it time to catch up.
        if (resumeFrom > 0 && t - resumeFrom > 1) setTimeout(() => void backfill(resumeFrom + 1, t - 1), 10_000);
      }
      onPrice(BigInt(parsed.price.price), BigInt(parsed.price.conf), t, d.binary.data[0]);
    } catch (e) {
      log("bad stream message:", (e as Error).message);
    }
  };
  es.onerror = () => {
    log("stream error; reconnecting in 3s");
    es.close();
    setTimeout(() => void stream(), 3_000);
  };
}

/** One pass for a scheduled run: check the gap since the last sweep, pay, expire, save, exit. */
async function sweep() {
  // Benchmarks trails live prices by a few seconds.
  const to = Math.floor(Date.now() / 1000) - 15;
  const from = lastSeen ? lastSeen + 1 : to - BACKFILL_MAX_SECS;
  if (from > to) return log("nothing new to check");
  await backfill(from, to);
  const until = Date.now() + WATCH_SECS * 1_000;
  for (let i = 1; Date.now() < until; i++) {
    try {
      if (i % 5 === 0) await refreshPolicies(); // pick up cover bought during this sweep
      await checkOnChain();
    } catch (e) {
      log("on-chain price check failed:", why(e));
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }
  await Promise.allSettled([...pending]);
  await expireFinished();
  lastSeen = recheckFrom !== null ? Math.max(from - 1, recheckFrom - 1) : to;
  saveState();
  log(`sweep done: checked up to ${lastSeen}${recheckFrom !== null ? ` (rechecking from ${recheckFrom} next time)` : ""}`);
}

async function main() {
  log(`keeper ${keypair.publicKey.toBase58()} on ${RPC_URL}${DRY_RUN ? " (DRY RUN)" : ""}${ONCE ? " (sweep)" : ""}`);
  await loadConfig();
  await refreshPolicies();
  log(`${active.size} active policies`);
  if (ONCE) return sweep();
  setInterval(
    () =>
      void refreshPolicies()
        .then(() => (refreshFailures = 0))
        .catch((e) => {
          log("refresh failed:", why(e));
          // Several in a row: start over with a fresh connection.
          if (++refreshFailures >= 3) {
            log("recreating the RPC connection");
            connection = makeConnection();
            refreshFailures = 0;
          }
        }),
    15_000,
  );
  // Heartbeat, so a keeper that has gone blind is obvious in the log.
  setInterval(() => log(`watching ${active.size} active policies; last price ${Math.floor(Date.now() / 1000) - lastSeen}s ago`), 300_000);
  setInterval(() => void expireFinished(), 60_000);
  setInterval(saveState, 10_000);
  // Hermes silent (no access, an outage): fall back to the on-chain price.
  setInterval(() => {
    if (Date.now() - lastStreamed > 15_000) void checkOnChain().catch((e) => log("on-chain price check failed:", why(e)));
  }, 3_000);
  await stream();
}


main()
  .then(() => {
    if (ONCE) process.exit(0);
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
