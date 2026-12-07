"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useWallet } from "@solana/wallet-adapter-react";
import { USDC_DECIMALS } from "@parachute/sdk";
import { Protect } from "@/components/Protect";
import { MyCover } from "@/components/MyCover";
import { Vault } from "@/components/Vault";
import { CLUSTER, usd } from "@/lib/env";
import { useMyPolicies, useProtocol, useSolPrice, useTokenBalance } from "@/lib/hooks";

// The wallet button reads browser-only state, so render it on the client only.
const WalletButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false },
);

export default function Home() {
  const [refreshKey, setRefreshKey] = useState(0);
  const bump = () => setRefreshKey((k) => k + 1);
  const [tab, setTab] = useState<"protect" | "vault">("protect");
  const { publicKey } = useWallet();
  const { price, error: priceError } = useSolPrice();
  const { state: protocol, error } = useProtocol(refreshKey);
  const { list } = useMyPolicies(refreshKey);
  const usdc = useTokenBalance(protocol?.config.usdcMint, refreshKey);
  const [faucetMsg, setFaucetMsg] = useState<string | null>(null);

  async function faucet() {
    if (!publicKey) return;
    setFaucetMsg("Minting…");
    const r = await fetch("/api/faucet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: publicKey.toBase58() }),
    });
    const j = await r.json();
    setFaucetMsg(r.ok ? `Sent 100 test USDC${j.gasSol ? ` and ${j.gasSol} SOL for fees` : ""}` : j.error);
    bump();
  }

  return (
    <main>
      <header>
        <div className="brand">
          <span className="logo">◓</span> Parachute
          <span className={`net ${CLUSTER}`}>{CLUSTER === "devnet" ? "Devnet" : "Mainnet"}</span>
        </div>
        <div className="ticker">
          SOL/USD <b>{price ? usd(price.price) : "…"}</b>
          <span className="muted small">Pyth</span>
        </div>
        <WalletButton />
      </header>

      <div className="hero">
        <h1>Don&apos;t get wicked out.</h1>
        <p>
          Price-touch cover for perp traders. If SOL hits your liquidation price, you get paid in the same minute.
          Settled by Pyth, paid by a fully backed vault, no claims.
        </p>
        <ol className="how">
          <li>
            <b>Paste your liquidation price</b>
            <span>from Phoenix or any perp venue</span>
          </li>
          <li>
            <b>Pay a small premium</b>
            <span>priced from the odds of a touch</span>
          </li>
          <li>
            <b>SOL touches it? You&apos;re paid</b>
            <span>automatically, in USDC, same minute</span>
          </li>
        </ol>
      </div>

      {error && <div className="card warn">{error}</div>}
      {priceError && <div className="card warn">Live price unavailable: {priceError}</div>}

      {publicKey && (
        <div className="balance">
          USDC balance: <b>{usdc === null ? "none" : usd(Number(usdc) / 10 ** USDC_DECIMALS)}</b>
          {CLUSTER === "devnet" && (
            <>
              <button className="ghost small" onClick={faucet}>
                Get 100 test USDC
              </button>
              {faucetMsg && <span className="muted small">{faucetMsg}</span>}
            </>
          )}
        </div>
      )}

      <nav className="tabs">
        <button className={tab === "protect" ? "on" : ""} onClick={() => setTab("protect")}>
          Protect
        </button>
        <button className={tab === "vault" ? "on" : ""} onClick={() => setTab("vault")}>
          Underwrite
        </button>
      </nav>

      {tab === "protect" ? (
        <div className="cols">
          <Protect price={price} protocol={protocol} usdcBalance={usdc} onBought={bump} />
          <MyCover list={list} price={price} protocol={protocol} onChange={bump} />
        </div>
      ) : (
        <Vault protocol={protocol} refreshKey={refreshKey} onChange={bump} />
      )}

      <footer className="muted small">
        Cover pays a fixed amount if the Pyth SOL/USD price touches your trigger during the window, whether or not your
        position was actually liquidated. It is a parametric product, not an insurance contract. Hackathon build: capped
        and unaudited.
      </footer>
    </main>
  );
}
