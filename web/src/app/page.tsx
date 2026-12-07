"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useWallet } from "@solana/wallet-adapter-react";
import type { WalletName } from "@solana/wallet-adapter-base";
import { PROGRAM_ID, USDC_DECIMALS } from "@parachute/sdk";
import { Protect } from "@/components/Protect";
import { MyCover } from "@/components/MyCover";
import { Vault } from "@/components/Vault";
import { LiveActivity, StatsStrip } from "@/components/Activity";
import { CLUSTER, explorerAddr, usd } from "@/lib/env";
import { useActivity, useMyPolicies, useProtocol, useSolBalance, useSolPrice, useTokenBalance } from "@/lib/hooks";

// The wallet button reads browser-only state, so render it on the client only.
const WalletButton = dynamic(
  async () => (await import("@solana/wallet-adapter-react-ui")).WalletMultiButton,
  { ssr: false },
);

const REPO_URL = "https://github.com/JahanzaibMohsin9/parachute";
const BURNER = "Burner Wallet" as WalletName;

export default function Home() {
  const [refreshKey, setRefreshKey] = useState(0);
  const bump = () => setRefreshKey((k) => k + 1);
  const [tab, setTab] = useState<"protect" | "vault">("protect");
  const { publicKey, select } = useWallet();
  const { price, error: priceError } = useSolPrice();
  const { state: protocol, error } = useProtocol(refreshKey);
  const { list } = useMyPolicies(refreshKey);
  const usdc = useTokenBalance(protocol?.config.usdcMint, refreshKey);
  const sol = useSolBalance(refreshKey);
  const activity = useActivity(refreshKey);
  const [faucetMsg, setFaucetMsg] = useState<string | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [trying, setTrying] = useState(false);
  const protectRef = useRef<HTMLDivElement>(null);

  async function faucet() {
    if (!publicKey || faucetBusy) return;
    setFaucetBusy(true);
    setFaucetMsg("Sending…");
    try {
      const r = await fetch("/api/faucet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: publicKey.toBase58() }),
      });
      const j = await r.json().catch(() => ({ error: `Faucet error (${r.status})` }));
      if (!r.ok) setFaucetMsg(j.error ?? `Faucet error (${r.status})`);
      else {
        const parts = [j.usdc ? `${j.usdc} test USDC` : "", j.gasSol ? `${j.gasSol.toFixed(3)} SOL for fees` : ""].filter(Boolean);
        setFaucetMsg(
          `Sent ${parts.join(" and ")}.` +
            (j.gasNeeded ? " The SOL faucet is low: get devnet SOL at faucet.solana.com." : ""),
        );
      }
    } catch {
      setFaucetMsg("Couldn't reach the faucet. Try again.");
    } finally {
      setFaucetBusy(false);
      bump();
    }
  }

  // "Try it free": connect the in-browser burner wallet, fund it from the
  // faucet, and bring the Protect form into view, pre-filled with a 10x long.
  function tryIt() {
    setTab("protect");
    setTrying(true);
    if (!publicKey) select(BURNER); // autoConnect connects it
    protectRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  useEffect(() => {
    if (!trying || !publicKey) return;
    setTrying(false);
    void faucet();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once when the wallet appears
  }, [trying, publicKey]);

  return (
    <main>
      <header>
        <div className="brand">
          {/* eslint-disable-next-line @next/next/no-img-element -- a 26px SVG needs no optimizing */}
          <img className="logo" src="/icon.svg" alt="" width={26} height={26} /> Parachute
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
          Price-touch cover for perp traders. If SOL hits your liquidation price, you get paid automatically, within minutes.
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
            <span>automatically, in USDC, within minutes</span>
          </li>
        </ol>
        {CLUSTER === "devnet" && (!publicKey || trying || faucetBusy) && (
          <div className="hero-cta">
            <button className="primary" onClick={tryIt} disabled={faucetBusy}>
              {faucetBusy ? "Funding your test wallet…" : "Try it free in 30 seconds"}
            </button>
            <span className="muted small">
              Opens an in-browser devnet wallet with 100 test USDC. No install, no real money.
            </span>
          </div>
        )}
      </div>

      <StatsStrip data={activity} />

      {error && <div className="card warn">{error}</div>}
      {priceError && <div className="card warn">Live price unavailable: {priceError}</div>}

      {publicKey && (
        <div className="balance">
          <span>
            USDC <b>{usd(Number(usdc ?? 0n) / 10 ** USDC_DECIMALS)}</b>
          </span>
          <span>
            SOL <b>{sol === null ? "…" : (sol / 1e9).toFixed(3)}</b>
          </span>
          {CLUSTER === "devnet" && (
            <>
              <button className="ghost small" disabled={faucetBusy} onClick={faucet}>
                {faucetBusy ? "Sending…" : "Get test USDC + SOL"}
              </button>
              {faucetMsg && <span className="muted small">{faucetMsg}</span>}
            </>
          )}
        </div>
      )}

      <div ref={protectRef} />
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
          <Protect
            price={price}
            protocol={protocol}
            usdcBalance={usdc}
            solBalance={sol}
            onBought={bump}
            onFaucet={CLUSTER === "devnet" ? faucet : undefined}
            faucetBusy={faucetBusy}
          />
          <div className="stack">
            <MyCover list={list} price={price} protocol={protocol} onChange={bump} />
            <LiveActivity data={activity} />
          </div>
        </div>
      ) : (
        <Vault protocol={protocol} usdcBalance={usdc} refreshKey={refreshKey} onChange={bump} />
      )}

      <footer className="muted small">
        <div className="footer-links">
          <a href={REPO_URL} target="_blank" rel="noreferrer">
            Source on GitHub
          </a>
          <a href={explorerAddr(PROGRAM_ID.toBase58())} target="_blank" rel="noreferrer">
            Program on Explorer
          </a>
          <a href={`${REPO_URL}#security`} target="_blank" rel="noreferrer">
            Security model
          </a>
          <a href="https://pyth.network/price-feeds/crypto-sol-usd" target="_blank" rel="noreferrer">
            Pyth SOL/USD
          </a>
        </div>
        Cover pays a fixed amount if the Pyth SOL/USD price touches your trigger during the window, whether or not your
        position was actually liquidated. It is a parametric product, not an insurance contract. Hackathon build: capped
        and unaudited.
      </footer>
    </main>
  );
}
