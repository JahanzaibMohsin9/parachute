import { UnsafeBurnerWalletAdapter } from "@solana/wallet-adapter-unsafe-burner";
import { Keypair } from "@solana/web3.js";

const STORAGE_KEY = "parachute:devnet-burner";

/**
 * The devnet burner wallet, kept in this browser's localStorage so a refresh
 * keeps the same address, and with it the cover bought and any payout made to
 * it. (The stock adapter makes a new keypair on every connect, which would
 * strand both.) Devnet only: the secret key is stored unencrypted.
 */
export class PersistentBurnerWalletAdapter extends UnsafeBurnerWalletAdapter {
  async connect(): Promise<void> {
    let keypair: Keypair | null = null;
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) keypair = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved)));
    } catch {
      keypair = null; // unreadable or blocked storage: start a fresh burner
    }
    if (!keypair) {
      keypair = Keypair.generate();
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(keypair.secretKey)));
      } catch {
        /* storage blocked: the burner lasts for this page only */
      }
    }
    // The stock adapter keeps its keypair in a private field.
    (this as unknown as { _keypair: Keypair })._keypair = keypair;
    this.emit("connect", keypair.publicKey);
  }
}
