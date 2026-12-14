"use client";

import { useCallback, useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import {
  ACCOUNT_DISC,
  POLICY_OWNER_OFFSET,
  POLICY_SIZE,
  PROGRAM_ID,
  SOL_USD_FEED_ID,
  configPda,
  decodeConfig,
  decodePolicy,
  shareMintPda,
  vaultPda,
  type ConfigAccount,
  type PolicyAccount,
} from "@parachute/sdk";
import { priceUrl } from "./env";

/** Little-endian u64 at `offset`. (The browser Buffer polyfill lacks readBigUInt64LE.) */
const u64 = (data: Uint8Array, offset: number) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);

export interface LivePrice {
  price: number;
  conf: number;
  publishTime: number;
  /** Read from Pyth's on-chain account, which updates less often than Hermes. */
  onChain: boolean;
}

/**
 * SOL/USD from Pyth (through /api/price), refreshed every 2 seconds.
 * While the feed is failing it says why and polls every 10 seconds instead.
 */
export function useSolPrice(feedId = SOL_USD_FEED_ID) {
  const [p, setP] = useState<LivePrice | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      let failed = false;
      try {
        const r = await fetch(priceUrl(feedId), { cache: "no-store" });
        const j = await r.json();
        const x = j.parsed?.[0]?.price;
        if (stop) return;
        if (x) {
          const scale = 10 ** x.expo;
          setP({ price: Number(x.price) * scale, conf: Number(x.conf) * scale, publishTime: x.publish_time, onChain: j.source === "onchain" });
          setError(null);
        } else {
          failed = true;
          setError(j.error ?? `Price feed unavailable (${r.status})`);
        }
      } catch {
        failed = true; // network hiccup: keep the last price
      }
      if (!stop) timer = setTimeout(tick, failed ? 10_000 : 2_000);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [feedId]);
  return { price: p, error };
}

export interface ProtocolState {
  config: ConfigAccount;
  vaultBalance: bigint;
  shareSupply: bigint;
}

/** Parachute config, vault balance and share supply. */
export function useProtocol(refreshKey = 0) {
  const { connection } = useConnection();
  const [state, setState] = useState<ProtocolState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const [cfg, vault, shares] = await connection.getMultipleAccountsInfo([configPda(), vaultPda(), shareMintPda()]);
      if (!cfg) {
        setError(`Parachute isn't deployed on this cluster yet (program ${PROGRAM_ID.toBase58()}).`);
        return;
      }
      setError(null);
      setState({
        config: decodeConfig(cfg.data),
        vaultBalance: vault ? u64(vault.data, 64) : 0n,
        shareSupply: shares ? u64(shares.data, 36) : 0n,
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }, [connection]);
  useEffect(() => {
    void load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [load, refreshKey]);
  return { state, error, reload: load };
}

export interface OwnedPolicy {
  address: PublicKey;
  policy: PolicyAccount;
}

/** The connected wallet's policies, newest first. */
export function useMyPolicies(refreshKey = 0) {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [list, setList] = useState<OwnedPolicy[]>([]);
  const load = useCallback(async () => {
    if (!publicKey) return setList([]);
    try {
      const accts = await connection.getProgramAccounts(PROGRAM_ID, {
        filters: [
          { dataSize: POLICY_SIZE },
          { memcmp: { offset: 0, bytes: bs58.encode(Buffer.from(ACCOUNT_DISC.Policy, "hex")) } },
          { memcmp: { offset: POLICY_OWNER_OFFSET, bytes: publicKey.toBase58() } },
        ],
      });
      setList(
        accts
          .map((a) => ({ address: a.pubkey, policy: decodePolicy(a.account.data) }))
          .sort((a, b) => b.policy.startTs - a.policy.startTs),
      );
    } catch {
      /* RPC hiccup: keep the last list */
    }
  }, [connection, publicKey]);
  useEffect(() => {
    void load();
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [load, refreshKey]);
  return { list, reload: load };
}

/** A token balance for the connected wallet (base units), or null if the account doesn't exist. */
export function useTokenBalance(mint: PublicKey | undefined, refreshKey = 0) {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [bal, setBal] = useState<bigint | null>(null);
  useEffect(() => {
    if (!mint || !publicKey) return setBal(null);
    let stop = false;
    const load = async () => {
      const ata = getAssociatedTokenAddressSync(mint, publicKey);
      const info = await connection.getAccountInfo(ata).catch(() => null);
      if (!stop) setBal(info ? u64(info.data, 64) : null);
    };
    void load();
    const id = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [connection, mint, publicKey, refreshKey]);
  return bal;
}

export interface ActivityRow {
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

export interface Activity {
  stats: {
    policiesSold: number;
    policiesPaid: number;
    activeCoverUsd: number;
    vaultUsd: number;
    sharePrice: number;
    paidOutUsd: number;
  };
  activity: ActivityRow[];
  payouts: ActivityRow[];
}

/** Protocol stats and recent on-chain activity (from /api/activity), refreshed every 20 seconds. */
export function useActivity(refreshKey = 0) {
  const [data, setData] = useState<Activity | null>(null);
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch("/api/activity", { cache: "no-store" });
        if (!r.ok) return;
        const j = (await r.json()) as Activity;
        if (!stop) setData(j);
      } catch {
        /* keep the last data */
      }
    };
    void load();
    const id = setInterval(load, 20_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [refreshKey]);
  return data;
}

/** The connected wallet's SOL balance in lamports, or null while unknown. */
export function useSolBalance(refreshKey = 0) {
  const { connection } = useConnection();
  const { publicKey } = useWallet();
  const [bal, setBal] = useState<number | null>(null);
  useEffect(() => {
    if (!publicKey) return setBal(null);
    let stop = false;
    const load = async () => {
      const lamports = await connection.getBalance(publicKey).catch(() => null);
      if (!stop && lamports !== null) setBal(lamports);
    };
    void load();
    const id = setInterval(load, 10_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [connection, publicKey, refreshKey]);
  return bal;
}

/** Seconds since epoch, ticking once a second. */
export function useNow() {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1_000);
    return () => clearInterval(id);
  }, []);
  return now;
}
