"use client";

import { explorerAddr, explorerTx, usd } from "@/lib/env";
import type { Activity, ActivityRow } from "@/lib/hooks";

const when = (t: number) =>
  new Date(t * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const link = (r: ActivityRow) => (r.sig ? explorerTx(r.sig) : explorerAddr(r.policy));

/** One line of numbers under the hero: what the protocol has done so far. */
export function StatsStrip({ data }: { data: Activity | null }) {
  const s = data?.stats;
  const items: [string, string][] = [
    ["Policies sold", s ? String(s.policiesSold) : "…"],
    ["Paid out", s ? `${s.policiesPaid} · ${usd(s.paidOutUsd, 0)}` : "…"],
    ["Vault", s ? usd(s.vaultUsd, 0) : "…"],
    ["Active cover", s ? usd(s.activeCoverUsd, 0) : "…"],
    ["Underwriter return", s ? `${((s.sharePrice - 1) * 100).toFixed(2)}%` : "…"],
  ];
  return (
    <div className="strip">
      {items.map(([k, v]) => (
        <div key={k}>
          <div className="muted small">{k}</div>
          <div className="strip-v">{v}</div>
        </div>
      ))}
      <div className="strip-note muted small">Live from Solana devnet</div>
    </div>
  );
}

/** Recent payouts with the Pyth price that paid them, then other activity. Every row links to Explorer. */
export function LiveActivity({ data }: { data: Activity | null }) {
  return (
    <section className="card">
      <h2>Recent payouts</h2>
      <p className="muted small">
        Each payout below was made by the program itself after checking a signed Pyth price inside the cover window, at
        or past the trigger. Click through to see the transaction.
      </p>
      {!data && <p className="muted">Loading from devnet…</p>}
      {data && data.payouts.length === 0 && <p className="muted">No payouts yet.</p>}
      <div className="feed">
        {data?.payouts.slice(0, 5).map((r) => (
          <a key={`p-${r.policy}`} className="feed-row paid" href={link(r)} target="_blank" rel="noreferrer">
            <span className="feed-main">
              <b className="accent">Paid {usd(r.payout ?? 0, 0)}</b>
              {r.trigger !== null && (
                <span>
                  {" "}
                  · {r.side === "long" ? "long" : "short"} trigger {usd(r.trigger)}, SOL touched {usd(r.price ?? 0)}
                </span>
              )}
            </span>
            <span className="muted small">
              {when(r.publishTime ?? r.time)}
              {r.premium !== null && ` · premium ${usd(r.premium)}`} ↗
            </span>
          </a>
        ))}
      </div>

      {data && data.activity.length > 0 && (
        <>
          <h3 className="feed-h">Latest activity</h3>
          <div className="feed">
            {data.activity.slice(0, 8).map((r) => (
              <a key={`${r.kind}-${r.policy}`} className="feed-row" href={link(r)} target="_blank" rel="noreferrer">
                <span className="feed-main">
                  <span className={`badge k-${r.kind}`}>{r.kind === "bought" ? "Bought" : r.kind === "paid" ? "Paid" : "Expired"}</span>{" "}
                  {usd(r.payout ?? 0, 0)} cover
                  {r.trigger !== null && ` · ${r.side} at ${usd(r.trigger)}`}
                </span>
                <span className="muted small">{when(r.time)} ↗</span>
              </a>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
