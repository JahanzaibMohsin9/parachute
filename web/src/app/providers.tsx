"use client";

import { useMemo, type ReactNode } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { PersistentBurnerWalletAdapter } from "@/lib/burner";
import { CLUSTER, RPC_URL } from "@/lib/env";
import "@solana/wallet-adapter-react-ui/styles.css";

export function Providers({ children }: { children: ReactNode }) {
  // Phantom, Backpack and other Wallet Standard wallets are detected automatically.
  // On devnet only, an in-browser "Burner Wallet" lets anyone try the whole
  // flow without setting up a devnet wallet (the faucet gives it USDC and gas).
  // It survives a refresh, so cover bought with it stays visible.
  const wallets = useMemo(
    () => (CLUSTER === "devnet" ? [new SolflareWalletAdapter(), new PersistentBurnerWalletAdapter()] : [new SolflareWalletAdapter()]),
    [],
  );
  return (
    <ConnectionProvider endpoint={RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
