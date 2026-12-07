// GET /api/activity: what Parachute has done on-chain, for the landing page.
//
// Two sources, both public:
// - policy accounts (one getProgramAccounts call): every policy that hasn't
//   been closed, with its terms and, once paid, the Pyth price that paid it;
// - the program's events in transaction logs, which add the transaction for
//   each purchase and payout and cover policies whose owners closed them.
// Transactions never change, so each is fetched once per server instance. The
// public devnet RPC rate-limits getTransaction, so only a few are fetched per
// refresh, newest first; the history fills in over a few page loads.
import { NextResponse } from "next/server";
import { Connection } from "@solana/web3.js";
import bs58 from "bs58";
import {
  ACCOUNT_DISC,
  POLICY_SIZE,
  PROGRAM_ID,
  STATUS_EXPIRED,
  STATUS_PAID,
  USDC_DECIMALS,
  configPda,
  decodeConfig,
  decodePolicy,
  eventsFromLogs,
  fromPythUnits,
  shareMintPda,
  vaultPda,
  type ParachuteEvent,
} from "@parachute/sdk";
import { rpcUrl } from "@/lib/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** SOL/USD on Pyth has exponent -8; events carry raw Pyth integers. */
const EVENT_EXPO = -8;
const SIG_LIMIT = 200;
const TX_PER_REFRESH = 12;
const REFRESH_MS = 15_000;

interface TxEvents {
  sig: string;
  time: number;
  events: ParachuteEvent[];
}

interface Row {
  kind: "bought" | "paid" | "expired";
  time: number;
  policy: string;
  sig: string | null;
  side: "long" | "short" | null;
  trigger: number | null;
  payout: number | null;
  premium: number | null;
  price?: number;
  publishTime?: number;
}

const txCache = new Map<string, TxEvents | null>();
let sigs: { sig: string; time: number }[] = [];
let lastRefresh = 0;
let inflight: Promise<void> | null = null;

const usdc = (n: bigint) => Number(n) / 10 ** USDC_DECIMALS;
const side = (s: number) => (s === 0 ? "long" : "short");

async function refresh(connection: Connection) {
  if (Date.now() - lastRefresh < REFRESH_MS) return;
  lastRefresh = Date.now();
  const list = await connection.getSignaturesForAddress(PROGRAM_ID, { limit: SIG_LIMIT });
  sigs = list.filter((s) => !s.err).map((s) => ({ sig: s.signature, time: s.blockTime ?? 0 }));
  let budget = TX_PER_REFRESH;
  for (const { sig } of sigs) {
    if (txCache.has(sig)) continue;
    if (budget-- <= 0) break;
    try {
      const tx = await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      if (!tx) continue;
      const events = tx.meta?.err ? [] : eventsFromLogs(tx.meta?.logMessages ?? []);
      txCache.set(sig, events.length ? { sig, time: tx.blockTime ?? 0, events } : null);
    } catch {
      break; // rate-limited: carry on next refresh
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function GET() {
  const connection = new Connection(rpcUrl(), "confirmed");
  if (!inflight) inflight = refresh(connection).catch(() => {}).finally(() => (inflight = null));

  let accounts, policyAccts;
  try {
    [accounts, policyAccts] = await Promise.all([
      connection.getMultipleAccountsInfo([configPda(), vaultPda(), shareMintPda()]),
      connection.getProgramAccounts(PROGRAM_ID, {
        filters: [{ dataSize: POLICY_SIZE }, { memcmp: { offset: 0, bytes: bs58.encode(Buffer.from(ACCOUNT_DISC.Policy, "hex")) } }],
      }),
    ]);
  } catch (e) {
    return NextResponse.json({ error: `RPC error: ${(e as Error).message}` }, { status: 502 });
  }
  await inflight;
  const [cfgInfo, vault, shares] = accounts;
  if (!cfgInfo) return NextResponse.json({ error: "Parachute is not initialized" }, { status: 503 });
  const config = decodeConfig(cfgInfo.data);
  const vaultUsd = vault ? usdc(vault.data.readBigUInt64LE(64)) : 0;
  const shareSupply = shares ? usdc(shares.data.readBigUInt64LE(36)) : 0;

  // Events by policy, oldest first.
  const boughtTx = new Map<string, { sig: string; time: number; ev: Extract<ParachuteEvent, { name: "CoverBought" }> }>();
  const paidTx = new Map<string, { sig: string; time: number; ev: Extract<ParachuteEvent, { name: "CoverPaid" }> }>();
  const expiredTx = new Map<string, { sig: string; time: number }>();
  for (const { sig } of [...sigs].reverse()) {
    const t = txCache.get(sig);
    if (!t) continue;
    for (const ev of t.events) {
      const key = "policy" in ev ? ev.policy.toBase58() : "";
      if (ev.name === "CoverBought") boughtTx.set(key, { sig, time: t.time, ev });
      if (ev.name === "CoverPaid") paidTx.set(key, { sig, time: t.time, ev });
      if (ev.name === "CoverExpired") expiredTx.set(key, { sig, time: t.time });
    }
  }

  const rows: Row[] = [];
  const seen = new Set<string>();
  // Live policy accounts first: the most complete record.
  for (const a of policyAccts) {
    const key = a.pubkey.toBase58();
    seen.add(key);
    const p = decodePolicy(a.account.data);
    const base = {
      policy: key,
      side: side(p.side),
      trigger: fromPythUnits(p.triggerPrice, p.expo),
      payout: usdc(p.payout),
      premium: usdc(p.premium),
    } as const;
    rows.push({ ...base, kind: "bought", time: p.startTs, sig: boughtTx.get(key)?.sig ?? null });
    if (p.status === STATUS_PAID)
      rows.push({
        ...base,
        kind: "paid",
        time: paidTx.get(key)?.time ?? p.settledPublishTime,
        sig: paidTx.get(key)?.sig ?? null,
        price: fromPythUnits(p.settledPrice, p.expo),
        publishTime: p.settledPublishTime,
      });
    if (p.status === STATUS_EXPIRED)
      rows.push({ ...base, kind: "expired", time: expiredTx.get(key)?.time ?? p.expiryTs, sig: expiredTx.get(key)?.sig ?? null });
  }
  // Closed policies are known only from their events.
  for (const [key, b] of boughtTx) {
    if (seen.has(key)) continue;
    const base = {
      policy: key,
      side: side(b.ev.side),
      trigger: fromPythUnits(b.ev.triggerPrice, EVENT_EXPO),
      payout: usdc(b.ev.payout),
      premium: usdc(b.ev.premium),
    } as const;
    rows.push({ ...base, kind: "bought", time: b.time, sig: b.sig });
    const paid = paidTx.get(key);
    if (paid)
      rows.push({
        ...base,
        kind: "paid",
        time: paid.time,
        sig: paid.sig,
        price: fromPythUnits(paid.ev.price, EVENT_EXPO),
        publishTime: paid.ev.publishTime,
      });
    const exp = expiredTx.get(key);
    if (exp) rows.push({ ...base, kind: "expired", time: exp.time, sig: exp.sig });
  }
  rows.sort((a, b) => b.time - a.time);
  const payouts = rows.filter((r) => r.kind === "paid");

  return NextResponse.json(
    {
      stats: {
        policiesSold: Number(config.policiesSold),
        policiesPaid: Number(config.policiesPaid),
        activeCoverUsd: usdc(config.totalLiability),
        vaultUsd,
        sharePrice: shareSupply > 0 ? vaultUsd / shareSupply : 1,
        paidOutUsd: payouts.reduce((s, r) => s + (r.payout ?? 0), 0),
      },
      activity: rows.slice(0, 15),
      payouts: payouts.slice(0, 10),
    },
    { headers: { "cache-control": "public, s-maxage=10, stale-while-revalidate=60" } },
  );
}
