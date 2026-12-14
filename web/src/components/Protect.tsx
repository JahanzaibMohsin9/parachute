"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  USDC_DECIMALS,
  configPda,
  estimateLiquidationPrice,
  policyPda,
  quoteFromJson,
  type QuoteJson,
} from "@parachute/sdk";
import { buildBuyCoverTxs, signAndSendInOrder, waitForFreshOnChainPrice } from "@parachute/sdk/pyth";
import { CLUSTER, explorerAddr, explorerTx, pct, usd } from "@/lib/env";
import { provablePrices } from "@/lib/price";
import type { LivePrice, ProtocolState } from "@/lib/hooks";
import { TxSteps, friendlyError, type Step } from "./TxSteps";

type Side = "long" | "short";

interface QuoteResponse {
  /** Set when no wallet is connected: an indicative, unsigned price. */
  preview?: boolean;
  quote?: QuoteJson;
  signature?: string;
  quoteSigner?: string;
  spot: number;
  probability: number;
  fairUsd: number;
  floorUsd?: number;
  premiumUsd: number;
  vol?: { annualVol: number; floor: number; realized24h: number | null; realized7d: number | null };
  error?: string;
}

interface Bought {
  policy: PublicKey;
  sig?: string;
  side: Side;
  trigger: number;
  payout: number;
  premium: number;
  expiry: number;
}

const DURATIONS = [
  { label: "1 hour", secs: 3_600 },
  { label: "6 hours", secs: 6 * 3_600 },
  { label: "24 hours", secs: 24 * 3_600 },
  { label: "3 days", secs: 3 * 24 * 3_600 },
];

/** Enough SOL for the purchase's fees and the rent it holds briefly (most comes back in the same flow). */
const MIN_SOL_TO_BUY = 0.016 * LAMPORTS_PER_SOL;
const MAX_LEVERAGE = 100;

/** "1,234.5", "$150", "10x" → number; anything else → NaN. */
const parseNum = (s: string) => (s.trim() === "" ? NaN : Number(s.replace(/[,$x\s]/gi, "")));

export function Protect({
  price,
  protocol,
  usdcBalance,
  solBalance,
  onBought,
  onFaucet,
  faucetBusy,
}: {
  price: LivePrice | null;
  protocol: ProtocolState | null;
  usdcBalance: bigint | null;
  solBalance: number | null;
  onBought: () => void;
  onFaucet?: () => void;
  faucetBusy?: boolean;
}) {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  const { setVisible: openWalletModal } = useWalletModal();

  const [side, setSide] = useState<Side>("long");
  const [entry, setEntry] = useState("");
  const [leverage, setLeverage] = useState("10");
  const [liqOverride, setLiqOverride] = useState("");
  const [payout, setPayout] = useState("50");
  const [duration, setDuration] = useState(24 * 3_600);

  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [txErr, setTxErr] = useState<string | null>(null);
  const [requote, setRequote] = useState(0);
  const [bought, setBought] = useState<Bought | null>(null);

  // Default the entry to the live price once; after that the field is the user's, even when empty.
  const entrySeeded = useRef(false);
  useEffect(() => {
    if (!entrySeeded.current && price) {
      entrySeeded.current = true;
      setEntry(price.price.toFixed(2));
    }
  }, [price]);

  const entryNum = parseNum(entry);
  const levNum = parseNum(leverage);
  const liqNum = parseNum(liqOverride);
  const payoutNum = parseNum(payout);
  const maxPayout = protocol ? Number(protocol.config.maxPayout) / 10 ** USDC_DECIMALS : null;

  const estimatedLiq = useMemo(() => {
    if (!(entryNum > 0 && levNum >= 1 && levNum <= MAX_LEVERAGE)) return null;
    return estimateLiquidationPrice(entryNum, levNum, side);
  }, [entryNum, levNum, side]);

  // The first thing wrong with the form, in words; nothing is quoted until it's fixed.
  const inputErr = useMemo(() => {
    if (liqOverride.trim()) {
      if (!(liqNum > 0)) return "Enter the liquidation price as a number, e.g. 135.20.";
    } else {
      if (!(entryNum > 0)) return "Enter your entry price.";
      if (!(levNum >= 1 && levNum <= MAX_LEVERAGE)) return `Leverage must be between 1x and ${MAX_LEVERAGE}x.`;
    }
    if (!(payoutNum >= 1)) return "The payout must be at least $1.";
    if (maxPayout !== null && payoutNum > maxPayout) return `The payout is capped at ${usd(maxPayout, 0)} per policy.`;
    return null;
  }, [liqOverride, liqNum, entryNum, levNum, payoutNum, maxPayout]);

  const trigger = inputErr ? null : liqOverride.trim() ? liqNum : estimatedLiq;
  const distance = price && trigger ? (trigger - price.price) / price.price : null;
  const wrongSide =
    price && trigger
      ? side === "long" && trigger >= price.price
        ? `For a long, the liquidation price is below SOL's price (${usd(price.price)}).`
        : side === "short" && trigger <= price.price
          ? `For a short, the liquidation price is above SOL's price (${usd(price.price)}).`
          : null
      : null;
  const formErr = inputErr ?? wrongSide;

  // Re-quote (debounced) whenever the inputs change. Depends on whether the
  // protocol has loaded, not on the object, which is refetched every 10s.
  const ready = protocol !== null;
  useEffect(() => {
    if (busy) return;
    setQuote(null);
    setQuoteErr(null);
    if (!trigger || formErr || !ready) return;
    let stale = false;
    const id = setTimeout(async () => {
      try {
        const r = await fetch("/api/quote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            buyer: wallet?.publicKey.toBase58(),
            side,
            triggerPrice: Number(trigger.toFixed(4)),
            payoutUsd: payoutNum,
            durationSecs: duration,
          }),
        });
        const j: QuoteResponse = await r.json();
        if (stale) return;
        if (!r.ok || j.error) setQuoteErr(j.error ?? `Quote failed (${r.status})`);
        else setQuote(j);
      } catch (e) {
        if (!stale) setQuoteErr(friendlyError(e));
      }
    }, 450);
    return () => {
      stale = true;
      clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- busy only pauses re-quoting
  }, [wallet, side, trigger, payoutNum, duration, ready, requote, formErr]);

  // Quotes expire: fetch a new one 15s before this one lapses.
  useEffect(() => {
    if (!quote?.quote || busy) return;
    const msLeft = Number(quote.quote.validUntil) * 1000 - Date.now() - 15_000;
    const id = setTimeout(() => setRequote((x) => x + 1), Math.max(1_000, msLeft));
    return () => clearTimeout(id);
  }, [quote, busy]);

  const premiumUnits = quote?.quote ? BigInt(quote.quote.premium) : null;
  const usdcShort = wallet && premiumUnits !== null && (usdcBalance ?? 0n) < premiumUnits;
  const solShort = wallet && solBalance !== null && solBalance < MIN_SOL_TO_BUY;

  async function buy() {
    if (!wallet || !quote?.quote || !quote.signature || !quote.quoteSigner || !protocol) return;
    if (usdcShort || solShort) return;
    setBusy(true);
    setSteps([]);
    setTxErr(null);
    try {
      const q = quoteFromJson(quote.quote);
      // A fresh Pyth update to post with the purchase, or Pyth's own on-chain account.
      const [{ source }] = await provablePrices(connection, q.feedId);
      const usdcMint = protocol.config.usdcMint;
      const txs = await buildBuyCoverTxs({
        connection,
        wallet,
        ...source,
        quote: q,
        signature: Uint8Array.from(Buffer.from(quote.signature, "base64")),
        quoteSigner: new PublicKey(quote.quoteSigner),
        config: configPda(),
        usdcMint,
        buyerUsdc: getAssociatedTokenAddressSync(usdcMint, wallet.publicKey),
      });
      let buySig: string | undefined;
      // The on-chain account must hold a recent price when the purchase lands.
      const { priceUpdate } = source;
      const waitForPrice = priceUpdate
        ? async () => {
            setWaiting(true);
            await waitForFreshOnChainPrice(connection, priceUpdate, q.feedId).finally(() => setWaiting(false));
          }
        : undefined;
      await signAndSendInOrder(
        connection,
        wallet,
        txs,
        (label, sig) => {
          if (/^Buy/i.test(label)) buySig = sig;
          setSteps((s) => [...s, { label, sig }]);
        },
        waitForPrice,
      );
      setBought({
        policy: policyPda(wallet.publicKey, q.nonce),
        sig: buySig,
        side,
        trigger: trigger ?? 0,
        payout: Number(q.payout) / 10 ** USDC_DECIMALS,
        premium: Number(q.premium) / 10 ** USDC_DECIMALS,
        expiry: Math.floor(Date.now() / 1000) + q.durationSecs,
      });
      setQuote(null);
      onBought();
    } catch (e) {
      setTxErr(friendlyError(e));
    } finally {
      setBusy(false);
      setRequote((x) => x + 1); // a fresh quote, ready for another purchase or a retry
    }
  }

  const floorApplied = quote && quote.floorUsd !== undefined && quote.premiumUsd <= quote.floorUsd + 0.005;
  const marginUsd = quote ? Math.max(0, quote.premiumUsd - quote.fairUsd) : 0;

  let action: React.ReactNode;
  if (!wallet) {
    action = (
      <button className="primary" onClick={() => openWalletModal(true)}>
        Connect a wallet to protect
      </button>
    );
  } else if (bought) {
    action = (
      <div className="success">
        <div className="success-title">✓ You&apos;re covered</div>
        <p>
          Pays <b>{usd(bought.payout)}</b> if SOL {bought.side === "long" ? "falls to" : "rises to"}{" "}
          <b>{usd(bought.trigger)}</b> before {new Date(bought.expiry * 1000).toLocaleString()}. The keeper pays you
          automatically; there is nothing to claim.
        </p>
        <div className="success-links small">
          <a href={explorerAddr(bought.policy.toBase58())} target="_blank" rel="noreferrer">
            Policy on Explorer
          </a>
          {bought.sig && (
            <a href={explorerTx(bought.sig)} target="_blank" rel="noreferrer">
              Purchase transaction
            </a>
          )}
        </div>
        <button
          className="ghost"
          onClick={() => {
            setBought(null);
            setSteps([]);
          }}
        >
          Protect another position
        </button>
      </div>
    );
  } else {
    action = (
      <>
        {usdcShort && (
          <div className="need">
            You need {usd(Number(premiumUnits) / 10 ** USDC_DECIMALS)} USDC for this premium and have{" "}
            {usd(Number(usdcBalance ?? 0n) / 10 ** USDC_DECIMALS)}.
            {CLUSTER === "devnet" && onFaucet && (
              <button className="ghost small" disabled={faucetBusy} onClick={onFaucet}>
                {faucetBusy ? "Sending…" : "Get 100 test USDC"}
              </button>
            )}
          </div>
        )}
        {!usdcShort && solShort && (
          <div className="need">
            You need about 0.016 SOL for network fees and temporary account rent (most of it comes back).
            {CLUSTER === "devnet" && onFaucet && (
              <button className="ghost small" disabled={faucetBusy} onClick={onFaucet}>
                {faucetBusy ? "Sending…" : "Get devnet SOL"}
              </button>
            )}
          </div>
        )}
        <button className="primary" disabled={!quote?.quote || busy || !!usdcShort || !!solShort} onClick={buy}>
          {waiting ? "Waiting for a fresh Pyth price…" : busy ? "Protecting…" : quote?.quote ? `Protect for ${usd(quote.premiumUsd)}` : "Protect position"}
        </button>
      </>
    );
  }

  return (
    <section className="card">
      <h2>Protect this position</h2>
      <p className="muted">
        Tell us about your perp. If SOL touches your liquidation price before the cover ends, the vault pays you
        automatically. No claim to file.
      </p>

      <div className="seg">
        <button className={side === "long" ? "on" : ""} onClick={() => setSide("long")}>
          Long SOL
        </button>
        <button className={side === "short" ? "on" : ""} onClick={() => setSide("short")}>
          Short SOL
        </button>
      </div>

      <div className="grid2">
        <label>
          Entry price
          <input inputMode="decimal" value={entry} onChange={(e) => setEntry(e.target.value)} placeholder="e.g. 150.00" />
        </label>
        <label>
          Leverage
          <input inputMode="decimal" value={leverage} onChange={(e) => setLeverage(e.target.value)} placeholder="e.g. 10" />
        </label>
      </div>
      <label>
        Liquidation price{" "}
        <span className="muted small">
          {estimatedLiq
            ? `estimated ${usd(estimatedLiq)}; paste the exact one from your perp venue to override`
            : "from your perp venue, or fill in entry and leverage to estimate it"}
        </span>
        <input
          inputMode="decimal"
          placeholder={estimatedLiq ? estimatedLiq.toFixed(2) : "e.g. 135.20"}
          value={liqOverride}
          onChange={(e) => setLiqOverride(e.target.value)}
        />
      </label>

      <div className="grid2">
        <label>
          Pay me if it touches (USDC)
          <input inputMode="decimal" value={payout} onChange={(e) => setPayout(e.target.value)} />
          {maxPayout !== null && <span className="muted small">max {usd(maxPayout, 0)} per policy</span>}
        </label>
        <label>
          Cover for
          <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
            {DURATIONS.map((d) => (
              <option key={d.secs} value={d.secs}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="quote">
        <Row k="SOL now" v={price ? usd(price.price) : "…"} />
        <Row k="Trigger" v={trigger ? usd(trigger) : "…"} />
        <Row
          k="Distance"
          v={distance !== null ? `${pct(Math.abs(distance), 2)} ${distance < 0 ? "below" : "above"} now` : "…"}
        />
        <Row k="Chance it pays" v={quote ? pct(quote.probability, 2) : "…"} />
        {quote?.vol && <Row k="SOL volatility used" v={volLabel(quote.vol)} sub />}
        {quote && !floorApplied && (
          <>
            <Row k="Fair value (chance × payout)" v={usd(quote.fairUsd)} sub />
            <Row k="Underwriter margin" v={usd(marginUsd)} sub />
          </>
        )}
        {quote && floorApplied && <Row k="Minimum premium (1% of payout, at least $0.25)" v={usd(quote.premiumUsd)} sub />}
        <div className="big">
          <div>
            <div className="muted small">You pay</div>
            <div className="num">{quote ? usd(quote.premiumUsd) : "…"}</div>
          </div>
          <div className="arrow">→</div>
          <div>
            <div className="muted small">You get if touched</div>
            <div className="num accent">{payoutNum > 0 ? usd(payoutNum) : "…"}</div>
          </div>
        </div>
        {quote && trigger && !formErr && (
          <div className="outcomes">
            <div className="muted small">
              If SOL {side === "long" ? "falls" : "rises"} to {usd(trigger)} within{" "}
              {DURATIONS.find((d) => d.secs === duration)?.label ?? "the window"}:
            </div>
            <div className="outcome bad">
              <b>Without Parachute</b>
              <span>Liquidated. Your margin is gone.</span>
            </div>
            <div className="outcome good">
              <b>With Parachute</b>
              <span>
                Still liquidated, but {usd(payoutNum)} USDC lands in your wallet within minutes (
                {usd(payoutNum - quote.premiumUsd)} after the premium).
              </span>
            </div>
            <div className="muted small">If it doesn&apos;t, your position carries on and the cover cost {usd(quote.premiumUsd)}.</div>
          </div>
        )}
        {formErr && <div className="error">{formErr}</div>}
        {!formErr && quoteErr && <div className="error">{quoteErr}</div>}
        {!wallet && quote && <div className="muted small">Indicative price. Connect a wallet to lock it in.</div>}
      </div>

      {action}
      <TxSteps steps={steps} error={txErr} />
      <p className="muted small">
        {price?.onChain
          ? "Your wallet signs once. Then the app waits for the next verified price in Pyth's on-chain account (usually under a minute) and buys the cover. Payouts use that account too right now, so a wick that comes and goes between its updates may not pay."
          : "Your wallet signs once. Then the app posts a verified Pyth price on-chain, buys the cover, and reclaims the temporary accounts' rent."}
      </p>
    </section>
  );
}

function volLabel(v: NonNullable<QuoteResponse["vol"]>) {
  const r7 = v.realized7d ?? 0;
  const r24 = v.realized24h ?? 0;
  const top = Math.max(r7, r24);
  const source =
    v.annualVol <= v.floor + 1e-9
      ? "floor"
      : `realized, last ${r7 >= r24 ? "7 days" : "24h"}${v.annualVol < top - 1e-9 ? `, capped from ${pct(top, 0)}` : ""}`;
  return `${pct(v.annualVol, 0)} a year (${source})`;
}

function Row({ k, v, sub }: { k: string; v: string; sub?: boolean }) {
  return (
    <div className={sub ? "row sub" : "row"}>
      <span className="muted">{k}</span>
      <span>{v}</span>
    </div>
  );
}
