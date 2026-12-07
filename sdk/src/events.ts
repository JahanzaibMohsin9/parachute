// Parachute's Anchor events, read back from transaction logs
// ("Program data: <base64>" lines). Discriminator = sha256("event:<Name>")[..8].
import { PublicKey } from "@solana/web3.js";
import { PROGRAM_ID } from "./constants.ts";
import { Reader, bytesToHex } from "./borsh.ts";

export const EVENT_DISC = {
  Deposited: "6f8d1a2da1236439",
  Withdrawn: "1459dfc6c27cdb0d",
  CoverBought: "80c453182fc2b366",
  CoverPaid: "b1289e47f544350b",
  CoverExpired: "655ca726cf92d591",
} as const;

export type ParachuteEvent =
  | { name: "Deposited"; depositor: PublicKey; amount: bigint; shares: bigint }
  | { name: "Withdrawn"; withdrawer: PublicKey; amount: bigint; shares: bigint }
  | {
      name: "CoverBought";
      policy: PublicKey;
      owner: PublicKey;
      side: number;
      triggerPrice: bigint;
      payout: bigint;
      premium: bigint;
      expiryTs: number;
    }
  | { name: "CoverPaid"; policy: PublicKey; owner: PublicKey; payout: bigint; price: bigint; publishTime: number }
  | { name: "CoverExpired"; policy: PublicKey; owner: PublicKey };

/** Decode one event payload (discriminator included), or null if it isn't a Parachute event. */
export function decodeEvent(data: Uint8Array): ParachuteEvent | null {
  if (data.length < 8) return null;
  const disc = bytesToHex(data.slice(0, 8));
  const r = new Reader(data).skip(8);
  switch (disc) {
    case EVENT_DISC.Deposited:
      return { name: "Deposited", depositor: r.pubkey(), amount: r.u64(), shares: r.u64() };
    case EVENT_DISC.Withdrawn:
      return { name: "Withdrawn", withdrawer: r.pubkey(), amount: r.u64(), shares: r.u64() };
    case EVENT_DISC.CoverBought:
      return {
        name: "CoverBought",
        policy: r.pubkey(),
        owner: r.pubkey(),
        side: r.u8(),
        triggerPrice: r.i64(),
        payout: r.u64(),
        premium: r.u64(),
        expiryTs: Number(r.i64()),
      };
    case EVENT_DISC.CoverPaid:
      return {
        name: "CoverPaid",
        policy: r.pubkey(),
        owner: r.pubkey(),
        payout: r.u64(),
        price: r.i64(),
        publishTime: Number(r.i64()),
      };
    case EVENT_DISC.CoverExpired:
      return { name: "CoverExpired", policy: r.pubkey(), owner: r.pubkey() };
    default:
      return null;
  }
}

/**
 * Events Parachute emitted in one transaction, from its log messages. Only
 * "Program data" lines printed while Parachute itself is executing count, so
 * another program can't forge them.
 */
export function eventsFromLogs(logs: string[], programId = PROGRAM_ID): ParachuteEvent[] {
  const id = programId.toBase58();
  const stack: string[] = [];
  const out: ParachuteEvent[] = [];
  for (const line of logs) {
    const invoke = line.match(/^Program (\w+) invoke \[\d+\]$/);
    if (invoke) {
      stack.push(invoke[1]);
      continue;
    }
    if (/^Program \w+ (success|failed)/.test(line)) {
      stack.pop();
      continue;
    }
    if (stack[stack.length - 1] === id && line.startsWith("Program data: ")) {
      const ev = decodeEvent(Uint8Array.from(Buffer.from(line.slice("Program data: ".length), "base64")));
      if (ev) out.push(ev);
    }
  }
  return out;
}
