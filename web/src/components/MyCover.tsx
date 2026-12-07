"use client";

import {
  useState } from "react";
import { useAnchorWallet,
  useConnection } from "@solana/wallet-adapter-react";
import { Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  GRACE_SECS,
  STATUS_ACTIVE,
  STATUS_LABEL,
  STATUS_PAID,
  USDC_DECIMALS,
  closePolicyIx,
  fromPythUnits,
} from "@parachute/sdk";
import { buildTriggerTxs, signAndSendInOrder } from "@parachute/sdk/pyth";
import { explorerAddr, priceUrl, usd } from "@/lib/env";
import { useNow, type LivePrice, type OwnedPolicy, type ProtocolState } from "@/lib/hooks";
import { TxSteps, friendlyError, type Step } from "./TxSteps";

const fmtLeft = (s: number) => {
  if (s <= 0) return "ended";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m left` : `${m}m ${s % 60}s left`;
};

export function MyCover({
  list,
  price,
  protocol,
  onChange,
}: {
  list: OwnedPolicy[];
  price: LivePrice | null;
  protocol: ProtocolState | null;
  onChange: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);
  const [steps, setSteps] = useState<Step[]>([]);
  const [err, setErr] = useState<string | null>(null);

  if (!wallet)
    return (
      <section className="card">
        <h2>Your cover</h2>
        <p className="muted">
          Connect a wallet to see your cover here. On devnet, the Burner Wallet works in the browser with no setup:
          the faucet gives it test USDC and SOL for fees.
        </p>
      </section>
    );

  async function claim(o: OwnedPolicy) {
    if (!wallet || !protocol) return;
    setBusy(o.address.toBase58());
    setSteps([]);
    setErr(null);
    try {
      const p = o.policy;
      const r = await fetch(priceUrl(p.feedId, true), { cache: "no-store" });
      const j = await r.json();
      const live = BigInt(j.parsed[0].price.price);
      const hit = p.side === 0 ? live <= p.triggerPrice : live >= p.triggerPrice;
      if (!hit) throw new Error("The live price isn't past your trigger any more. The keeper pays automatically if it touched earlier.");
      const usdcMint = protocol.config.usdcMint;
      const txs = await buildTriggerTxs({
        connection,
        wallet,
        updateData: j.binary.data[0],
        feedId: p.feedId,
        policy: o.address,
        policyOwner: p.owner,
        usdcMint,
        ownerUsdc: getAssociatedTokenAddressSync(usdcMint, p.owner, true),
      });
      await signAndSendInOrder(connection, wallet, txs, (label, sig) => setSteps((s) => [...s, { label, sig }]));
      onChange();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  async function close(o: OwnedPolicy) {
    if (!wallet) return;
    setBusy(o.address.toBase58());
    setErr(null);
    try {
      const tx = new Transaction().add(closePolicyIx(wallet.publicKey, o.policy.nonce));
      tx.feePayer = wallet.publicKey;
      tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
      const signed = await wallet.signTransaction(tx);
      const sig = await connection.sendRawTransaction(signed.serialize());
      await connection.confirmTransaction(sig, "confirmed");
      onChange();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card">
      <h2>Your cover</h2>
      {list.length === 0 && <p className="muted">No cover yet.</p>}
      <div className="policies">
        {list.map((o) => {
          const p = o.policy;
          const trig = fromPythUnits(p.triggerPrice, p.expo);
          const payout = Number(p.payout) / 10 ** USDC_DECIMALS;
          const premium = Number(p.premium) / 10 ** USDC_DECIMALS;
          const live = price?.price;
          const touchedNow = live !== undefined && (p.side === 0 ? live <= trig : live >= trig);
          const inWindow = now <= p.expiryTs;
          const key = o.address.toBase58();
          return (
            <div key={key} className={`policy s${p.status}`}>
              <div className="ptop">
                <span className={`badge s${p.status}`}>{STATUS_LABEL[p.status] ?? "?"}</span>
                <span>
                  {p.side === 0 ? "Long" : "Short"} · trigger {usd(trig)}
                </span>
                <a className="small muted" href={explorerAddr(key)} target="_blank" rel="noreferrer">
                  {key.slice(0, 4)}…{key.slice(-4)}
                </a>
              </div>
              <div className="pbody">
                <span>
                  Pays <b>{usd(payout)}</b> · cost {usd(premium)}
                </span>
                {p.status === STATUS_ACTIVE && <span className="muted">{fmtLeft(p.expiryTs - now)}</span>}
                {p.status === STATUS_PAID && (
                  <span className="accent">
                    Paid at {usd(fromPythUnits(p.settledPrice, p.expo))} on{" "}
                    {new Date(p.settledPublishTime * 1000).toLocaleString()}
                  </span>
                )}
              </div>
              <div className="pactions">
                {p.status === STATUS_ACTIVE && touchedNow && inWindow && (
                  <button className="primary small" disabled={!!busy} onClick={() => claim(o)}>
                    {busy === key ? "Claiming…" : "Touched: claim now"}
                  </button>
                )}
                {p.status === STATUS_ACTIVE && now > p.expiryTs + GRACE_SECS && (
                  <span className="muted small">Ended; the keeper will release it.</span>
                )}
                {p.status !== STATUS_ACTIVE && (
                  <button className="ghost small" disabled={!!busy} onClick={() => close(o)}>
                    {busy === key ? "Closing…" : "Close and reclaim rent"}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <TxSteps steps={steps} error={err} />
    </section>
  );
}
