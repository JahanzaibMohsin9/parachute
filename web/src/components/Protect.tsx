"use client";

import {
  useEffect,
  useMemo,
  useState } from "react";
import { useAnchorWallet,
  useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  USDC_DECIMALS,
  configPda,
  estimateLiquidationPrice,
  quoteFromJson,
  type QuoteJson,
} from "@parachute/sdk";
import { buildBuyCoverTxs, signAndSendInOrder } from "@parachute/sdk/pyth";
import { pct, priceUrl, usd } from "@/lib/env";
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
  premiumUsd: number;
  error?: string;
}

const DURATIONS = [
  { label: "1 hour", secs: 3_600 },
  { label: "6 hours", secs: 6 * 3_600 },
  { label: "24 hours", secs: 24 * 3_600 },
  { label: "3 days", secs: 3 * 24 * 3_600 },
];

export function Protect({
  price,
  protocol,
  usdcBalance,
  onBought,
}: {
  price: LivePrice | null;
  protocol: ProtocolState | null;
  usdcBalance: bigint | null;
  onBought: () => void;
}) {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();

  const [side, setSide] = useState<Side>("long");
  const [entry, setEntry] = useState("");
  const [leverage, setLeverage] = useState("10");
  const [liqOverride, setLiqOverride] = useState("");
  const [payout, setPayout] = useState("50");
  const [duration, setDuration] = useState(24 * 3_600);

  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteErr, setQuoteErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [txErr, setTxErr] = useState<string | null>(null);
  const [requote, setRequote] = useState(0);

  // Default the entry to the live price once.
  useEffect(() => {
    if (!entry && price) setEntry(price.price.toFixed(2));
  }, [price, entry]);

  const estimatedLiq = useMemo(() => {
    const e = Number(entry);
    const l = Number(leverage);
    if (!(e > 0 && l >= 1)) return null;
    try {
      return estimateLiquidationPrice(e, l, side);
    } catch {
      return null;
    }
  }, [entry, leverage, side]);

  const trigger = liqOverride ? Number(liqOverride) : estimatedLiq;
  const distance = price && trigger ? (trigger - price.price) / price.price : null;
  const maxPayout = protocol ? Number(protocol.config.maxPayout) / 10 ** USDC_DECIMALS : null;

  // Re-quote (debounced) whenever the inputs change. Depends on whether the
  // protocol has loaded, not on the object, which is refetched every 10s.
  const ready = protocol !== null;
  useEffect(() => {
    if (busy) return;
    setQuote(null);
    setQuoteErr(null);
    if (!trigger || !(Number(payout) >= 1) || !ready) return;
    const id = setTimeout(async () => {
      try {
        const r = await fetch("/api/quote", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            buyer: wallet?.publicKey.toBase58(),
            side,
            triggerPrice: Number(trigger.toFixed(4)),
            payoutUsd: Number(payout),
            durationSecs: duration,
          }),
        });
        const j: QuoteResponse = await r.json();
        if (!r.ok || j.error) setQuoteErr(j.error ?? `Quote failed (${r.status})`);
        else setQuote(j);
      } catch (e) {
        setQuoteErr(friendlyError(e));
      }
    }, 450);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- busy only pauses re-quoting
  }, [wallet, side, trigger, payout, duration, ready, requote]);

  // Quotes expire: fetch a new one 15s before this one lapses.
  useEffect(() => {
    if (!quote?.quote || busy) return;
    const msLeft = Number(quote.quote.validUntil) * 1000 - Date.now() - 15_000;
    const id = setTimeout(() => setRequote((x) => x + 1), Math.max(1_000, msLeft));
    return () => clearTimeout(id);
  }, [quote, busy]);

  async function buy() {
    if (!wallet || !quote?.quote || !quote.signature || !quote.quoteSigner || !protocol) return;
    setBusy(true);
    setSteps([]);
    setTxErr(null);
    try {
      const q = quoteFromJson(quote.quote);
      const premium = q.premium;
      if (usdcBalance !== null && usdcBalance < premium) throw new Error("Not enough USDC for the premium.");
      // Fetch a fresh Pyth update to post with the purchase.
      const r = await fetch(priceUrl(q.feedId, true), { cache: "no-store" });
      const updateData: string = (await r.json()).binary.data[0];
      const usdcMint = protocol.config.usdcMint;
      const txs = await buildBuyCoverTxs({
        connection,
        wallet,
        updateData,
        quote: q,
        signature: Uint8Array.from(Buffer.from(quote.signature, "base64")),
        quoteSigner: new PublicKey(quote.quoteSigner),
        config: configPda(),
        usdcMint,
        buyerUsdc: getAssociatedTokenAddressSync(usdcMint, wallet.publicKey),
      });
      await signAndSendInOrder(connection, wallet, txs, (label, sig) => setSteps((s) => [...s, { label, sig }]));
      setQuote(null);
      onBought();
    } catch (e) {
      setTxErr(friendlyError(e));
    } finally {
      setBusy(false);
      setRequote((x) => x + 1); // a fresh quote, ready for another purchase or a retry
    }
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
          <input inputMode="decimal" value={entry} onChange={(e) => setEntry(e.target.value)} />
        </label>
        <label>
          Leverage
          <input inputMode="decimal" value={leverage} onChange={(e) => setLeverage(e.target.value)} />
        </label>
      </div>
      <label>
        Liquidation price{" "}
        <span className="muted small">
          {estimatedLiq ? `estimated ${usd(estimatedLiq)}; paste the exact one from Phoenix to override` : ""}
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
        <Row k="Distance" v={distance !== null ? pct(distance, 2) : "…"} />
        <Row k="Chance it pays" v={quote ? pct(quote.probability, 2) : "…"} />
        <div className="big">
          <div>
            <div className="muted small">You pay</div>
            <div className="num">{quote ? usd(quote.premiumUsd) : "…"}</div>
          </div>
          <div className="arrow">→</div>
          <div>
            <div className="muted small">You get if touched</div>
            <div className="num accent">{Number(payout) > 0 ? usd(Number(payout)) : "…"}</div>
          </div>
        </div>
        {quoteErr && <div className="error">{quoteErr}</div>}
        {!wallet && quote && <div className="muted small">Indicative price. Connect a wallet to lock it in.</div>}
      </div>

      <button className="primary" disabled={!quote?.quote || busy || !wallet} onClick={buy}>
        {busy
          ? "Protecting…"
          : !wallet
            ? "Connect a wallet to protect"
            : quote?.quote
              ? `Protect for ${usd(quote.premiumUsd)}`
              : "Protect position"}
      </button>
      <TxSteps steps={steps} error={txErr} />
      <p className="muted small">
        Your wallet signs once. Then the app posts a verified Pyth price on-chain, buys the cover, and reclaims the
        temporary accounts&apos; rent.
      </p>
    </section>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="row">
      <span className="muted">{k}</span>
      <span>{v}</span>
    </div>
  );
}
