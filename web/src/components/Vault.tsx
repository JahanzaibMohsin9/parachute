"use client";

import { useState } from "react";
import { useAnchorWallet, useConnection } from "@solana/wallet-adapter-react";
import { Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { USDC_DECIMALS, depositIx, shareMintPda, withdrawIx } from "@parachute/sdk";
import { pct, usd } from "@/lib/env";
import { useTokenBalance, type ProtocolState } from "@/lib/hooks";
import { TxSteps, friendlyError, type Step } from "./TxSteps";

const toUnits = (s: string) => BigInt(Math.round(Number(s) * 10 ** USDC_DECIMALS));
const fromUnits = (n: bigint) => Number(n) / 10 ** USDC_DECIMALS;

export function Vault({ protocol, refreshKey, onChange }: { protocol: ProtocolState | null; refreshKey: number; onChange: () => void }) {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  const shares = useTokenBalance(shareMintPda(), refreshKey);
  const [amount, setAmount] = useState("100");
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [err, setErr] = useState<string | null>(null);

  if (!protocol) return null;
  const { config, vaultBalance, shareSupply } = protocol;
  const assets = fromUnits(vaultBalance);
  const liability = fromUnits(config.totalLiability);
  const sharePrice = shareSupply > 0n ? Number(vaultBalance) / Number(shareSupply) : 1;
  const myValue = shares ? fromUnits(shares) * sharePrice : 0;
  const free = Math.max(0, assets - liability);

  async function run(kind: "deposit" | "withdraw") {
    if (!wallet) return;
    setBusy(true);
    setSteps([]);
    setErr(null);
    try {
      const usdcAta = getAssociatedTokenAddressSync(config.usdcMint, wallet.publicKey);
      const shareAta = getAssociatedTokenAddressSync(shareMintPda(), wallet.publicKey);
      const tx = new Transaction().add(
        createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, shareAta, wallet.publicKey, shareMintPda()),
        createAssociatedTokenAccountIdempotentInstruction(wallet.publicKey, usdcAta, wallet.publicKey, config.usdcMint),
      );
      if (kind === "deposit") {
        tx.add(depositIx(wallet.publicKey, config.usdcMint, usdcAta, shareAta, toUnits(amount)));
      } else {
        // Convert the USDC amount the user typed into shares at today's share price.
        let want = BigInt(Math.floor(Number(toUnits(amount)) / sharePrice));
        if (shares !== null && want > shares) want = shares; // "withdraw everything" without dust errors
        tx.add(withdrawIx(wallet.publicKey, config.usdcMint, usdcAta, shareAta, want));
      }
      tx.feePayer = wallet.publicKey;
      tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
      const signed = await wallet.signTransaction(tx);
      const sig = await connection.sendRawTransaction(signed.serialize());
      await connection.confirmTransaction(sig, "confirmed");
      setSteps([{ label: kind === "deposit" ? "Deposited" : "Withdrew", sig }]);
      onChange();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Underwriting vault</h2>
      <p className="muted">
        Underwriters earn the premiums and pay the payouts. Every policy is fully backed: the program refuses cover the
        vault can&apos;t pay and withdrawals that would leave cover unbacked.
      </p>
      <div className="stats">
        <Stat k="Vault" v={usd(assets)} />
        <Stat k="Backing active cover" v={usd(liability)} />
        <Stat k="Utilization" v={assets > 0 ? pct(liability / assets) : "0%"} />
        <Stat k="Share price" v={sharePrice.toFixed(4)} />
        <Stat k="Policies sold / paid" v={`${config.policiesSold} / ${config.policiesPaid}`} />
        <Stat k="Your position" v={usd(myValue)} />
      </div>
      {wallet && (
        <>
          <label>
            Amount (USDC)
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <div className="grid2">
            <button className="primary" disabled={busy || config.paused} onClick={() => run("deposit")}>
              Deposit
            </button>
            <button className="ghost" disabled={busy || !shares} onClick={() => run("withdraw")}>
              Withdraw (free: {usd(free)})
            </button>
          </div>
        </>
      )}
      <p className="muted small">
        Caps: {usd(fromUnits(config.maxTvl), 0)} TVL · {usd(fromUnits(config.maxPayout), 0)} per policy · liability ≤{" "}
        {config.maxLiabilityBps / 100}% of the vault
      </p>
      <TxSteps steps={steps} error={err} />
    </section>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="stat">
      <div className="muted small">{k}</div>
      <div className="num">{v}</div>
    </div>
  );
}
