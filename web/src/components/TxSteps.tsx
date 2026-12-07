"use client";

import { explorerTx } from "@/lib/env";

export interface Step {
  label: string;
  sig?: string;
}

export function TxSteps({ steps, error }: { steps: Step[]; error?: string | null }) {
  if (!steps.length && !error) return null;
  return (
    <div className="steps">
      {steps.map((s, i) => (
        <div key={i} className="step">
          <span className="dot ok" />
          <span>{s.label}</span>
          {s.sig && (
            <a href={explorerTx(s.sig)} target="_blank" rel="noreferrer">
              view
            </a>
          )}
        </div>
      ))}
      {error && <div className="error">{error}</div>}
    </div>
  );
}

// Parachute's error codes, in declaration order (Anchor numbers them from 6000),
// with what a user should read. Keep in sync with programs/parachute/src/errors.rs.
const PROGRAM_ERRORS: [string, string][] = [
  ["Paused", "New cover and deposits are paused right now."],
  ["ZeroAmount", "Enter an amount above zero."],
  ["MathOverflow", "That amount is too large."],
  ["VaultDrained", "The vault was emptied by payouts, so deposits are closed."],
  ["TvlCapExceeded", "That deposit would take the vault over its cap."],
  ["InsufficientFreeLiquidity", "That much can't leave yet: it's backing active cover. Try a smaller amount."],
  ["LiabilityCapExceeded", "The vault can't back that much cover right now. Try a smaller payout."],
  ["PayoutCapExceeded", "That payout is above the per-policy cap."],
  ["BadSignatureInstruction", "The quote signature was missing. Get a fresh quote and try again."],
  ["WrongQuoteSigner", "The quote wasn't signed by Parachute. Get a fresh quote."],
  ["QuoteMismatch", "The quote was changed after signing. Get a fresh quote."],
  ["QuoteExpired", "The quote expired before it landed. Get a fresh quote and approve a little faster."],
  ["WrongBuyer", "This quote is for a different wallet."],
  ["InvalidQuote", "The quote is invalid. Get a fresh quote."],
  ["WrongFeed", "Wrong price feed."],
  ["UnverifiedPrice", "The posted Pyth price wasn't fully verified. Try again."],
  ["StalePrice", "The price moved on before the transaction landed. Try again."],
  ["WrongExponent", "Price format mismatch. Try again."],
  ["TooCloseToTrigger", "SOL is now too close to your trigger to sell cover. Pick a trigger further away."],
  ["PolicyNotActive", "This cover is already settled."],
  ["OutsideWindow", "That price is outside the cover window."],
  ["NotTouched", "The price hasn't touched your trigger."],
  ["NotExpired", "This cover hasn't ended yet."],
  ["PolicyStillOpen", "Only settled cover can be closed."],
  ["InvalidConfig", "Those risk settings are outside the program's bounds."],
  ["LowConfidence", "Pyth's price is too uncertain right now (wide confidence interval). Try again in a moment."],
];

export function friendlyError(e: unknown): string {
  const err = e as Error & { logs?: string[] };
  const m = `${err?.message ?? String(e)}\n${(err?.logs ?? []).join("\n")}`;
  if (/User rejected|rejected the request/i.test(m)) return "You cancelled in your wallet.";
  const name = m.match(/Error Code: (\w+)/)?.[1];
  const hex = m.match(/custom program error: 0x([0-9a-f]+)/i)?.[1];
  const byName = name ? PROGRAM_ERRORS.find(([n]) => n === name) : undefined;
  const byCode = hex ? PROGRAM_ERRORS[parseInt(hex, 16) - 6000] : undefined;
  const known = byName ?? byCode;
  if (known) return known[1];
  if (name) return `Program refused: ${name}`;
  if (/insufficient lamports|Attempt to debit/i.test(m)) return "Not enough SOL for fees. On devnet, use the faucet button above.";
  if (/insufficient/i.test(m)) return "Not enough SOL or USDC in this wallet.";
  if (/block height exceeded|expired/i.test(m)) return "The network was slow and the transaction expired. Try again.";
  const first = (err?.message ?? String(e)).split("\n")[0];
  return first.length > 240 ? first.slice(0, 240) + "…" : first;
}
