// Deploy (or upgrade) an SBPF program through the upgradeable loader using
// only @solana/web3.js. Needed because Solana CLI 3.x can't parse SBPF v3
// ELFs, and devnet now only accepts v3 deployments (SIMD-0500).
//
//   npx tsx scripts/deploy-program.ts [--so target/deploy/parachute.so]
//       [--program keys/program.json] [--buffer keys/buffer.json]
//       [--authority keys/admin.json] [--url https://api.devnet.solana.com]
//
// It's resumable: chunks already written to the buffer are skipped. It
// throttles itself for public RPCs, and checks the whole buffer against the
// file before deploying. If the program already exists, it upgrades it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const SO = arg("so", "target/deploy/parachute.so");
const URL = arg("url", process.env.RPC_URL ?? "https://api.devnet.solana.com");
const load = (p: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const authority = load(arg("authority", "keys/admin.json"));
const program = load(arg("program", "keys/program.json"));
const bufferPath = arg("buffer", "keys/buffer.json");
if (!existsSync(bufferPath)) writeFileSync(bufferPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const buffer = load(bufferPath);

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const HEADER = 37; // Buffer { authority: Option<Pubkey> }
const CHUNK = 900;

const elf = readFileSync(SO);
const c = new Connection(URL, "confirmed");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ix(tag: number, keys: TransactionInstruction["keys"], extra: Buffer = Buffer.alloc(0)) {
  const data = Buffer.alloc(4 + extra.length);
  data.writeUInt32LE(tag, 0);
  extra.copy(data, 4);
  return new TransactionInstruction({ programId: LOADER, keys, data });
}
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

async function retry<T>(f: () => Promise<T>, what: string): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 8) throw e;
      console.log(`  ${what}: ${(e as Error).message.slice(0, 80)}; retrying`);
      await sleep(1500 * (i + 1));
    }
  }
}

async function ensureBuffer() {
  const info = await retry(() => c.getAccountInfo(buffer.publicKey), "getAccountInfo");
  if (info && info.data.length !== HEADER + elf.length) {
    console.log(`buffer ${buffer.publicKey.toBase58()} has the wrong size; closing it`);
    await retry(
      () =>
        sendAndConfirmTransaction(
          c,
          new Transaction().add(ix(5, [w(buffer.publicKey), w(authority.publicKey), r(authority.publicKey, true)])),
          [authority],
        ),
      "close buffer",
    );
  } else if (info) {
    console.log(`resuming buffer ${buffer.publicKey.toBase58()}`);
    return Buffer.from(info.data.subarray(HEADER));
  }
  const space = HEADER + elf.length;
  const lamports = await c.getMinimumBalanceForRentExemption(space);
  console.log(`creating buffer ${buffer.publicKey.toBase58()} (${space} bytes, ${lamports / 1e9} SOL rent)`);
  await retry(
    () =>
      sendAndConfirmTransaction(
        c,
        new Transaction().add(
          SystemProgram.createAccount({ fromPubkey: authority.publicKey, newAccountPubkey: buffer.publicKey, lamports, space, programId: LOADER }),
          ix(0, [w(buffer.publicKey), r(authority.publicKey)]),
        ),
        [authority, buffer],
      ),
    "create buffer",
  );
  return Buffer.alloc(elf.length);
}

function writeTx(offset: number, bytes: Buffer, blockhash: string) {
  const extra = Buffer.concat([Buffer.from(new Uint32Array([offset]).buffer), u64(bytes.length), bytes]);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }),
    ix(1, [w(buffer.publicKey), r(authority.publicKey, true)], extra),
  );
  tx.feePayer = authority.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(authority);
  return tx;
}

async function writeAll(onChain: Buffer) {
  let todo: number[] = [];
  for (let off = 0; off < elf.length; off += CHUNK) {
    if (!onChain.subarray(off, off + CHUNK).equals(elf.subarray(off, off + CHUNK))) todo.push(off);
  }
  console.log(`${todo.length} of ${Math.ceil(elf.length / CHUNK)} chunks to write`);
  // Small batches, each with a fresh blockhash (they expire after ~60s, and a
  // public RPC takes a second or more per send), sent by a few workers at once.
  const BATCH = 40;
  const WORKERS = 4;
  let stalls = 0;
  for (let round = 1; todo.length > 0; round++) {
    if (stalls >= 8) throw new Error(`${todo.length} chunks still unwritten; no progress in 8 batches`);
    const batch = todo.slice(0, BATCH);
    const { blockhash } = await retry(() => c.getLatestBlockhash(), "getLatestBlockhash");
    const sent = new Map<string, number>();
    let refused = 0;
    let next = 0;
    const worker = async () => {
      while (next < batch.length) {
        const off = batch[next++];
        const tx = writeTx(off, elf.subarray(off, off + CHUNK), blockhash);
        try {
          sent.set(await c.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 }), off);
        } catch (e) {
          if (++refused <= 2) console.log(`  send refused: ${(e as Error).message.slice(0, 90)}`);
          await sleep(3000); // rate limited; this chunk is retried in a later batch
        }
      }
    };
    await Promise.all(Array.from({ length: WORKERS }, worker));
    await sleep(6000);
    const sigs = [...sent.keys()];
    const landed = new Set<number>();
    const st = await retry(() => c.getSignatureStatuses(sigs), "getSignatureStatuses");
    st.value.forEach((x, j) => {
      if (x && !x.err && (x.confirmationStatus === "confirmed" || x.confirmationStatus === "finalized")) landed.add(sent.get(sigs[j])!);
    });
    // Landed chunks are done; the rest go to the back of the queue.
    todo = [...todo.slice(BATCH), ...batch.filter((off) => !landed.has(off))];
    stalls = landed.size === 0 ? stalls + 1 : 0;
    console.log(`batch ${round}: ${landed.size}/${batch.length} landed (${refused} refused), ${todo.length} left`);
  }
}

async function verifyBuffer() {
  const parts: Buffer[] = [];
  for (let off = 0; off < elf.length; off += 65_536) {
    const info = await retry(
      () => c.getAccountInfo(buffer.publicKey, { dataSlice: { offset: HEADER + off, length: Math.min(65_536, elf.length - off) } }),
      "read buffer",
    );
    parts.push(Buffer.from(info!.data));
  }
  if (!Buffer.concat(parts).equals(elf)) throw new Error("buffer does not match the file");
  console.log("buffer verified byte-for-byte");
}

async function main() {
  console.log(`${SO}: ${elf.length} bytes, e_flags ${elf.readUInt32LE(48)} -> program ${program.publicKey.toBase58()} on ${URL}`);
  const onChain = await ensureBuffer();
  await writeAll(onChain);
  await verifyBuffer();

  const [programData] = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER);
  const existing = await retry(() => c.getAccountInfo(program.publicKey), "getAccountInfo");
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }));
  const signers = [authority];
  if (existing) {
    console.log("program exists: upgrading");
    tx.add(
      ix(3, [
        w(programData),
        w(program.publicKey),
        w(buffer.publicKey),
        w(authority.publicKey),
        r(SYSVAR_RENT_PUBKEY),
        r(SYSVAR_CLOCK_PUBKEY),
        r(authority.publicKey, true),
      ]),
    );
  } else {
    // Room to grow for later upgrades.
    const maxLen = elf.length * 2;
    tx.add(
      SystemProgram.createAccount({
        fromPubkey: authority.publicKey,
        newAccountPubkey: program.publicKey,
        lamports: await c.getMinimumBalanceForRentExemption(36),
        space: 36,
        programId: LOADER,
      }),
      ix(
        2,
        [
          w(authority.publicKey, true),
          w(programData),
          w(program.publicKey),
          w(buffer.publicKey),
          r(SYSVAR_RENT_PUBKEY),
          r(SYSVAR_CLOCK_PUBKEY),
          r(SystemProgram.programId),
          r(authority.publicKey, true),
        ],
        u64(maxLen),
      ),
    );
    signers.push(program);
  }
  const sig = await retry(() => sendAndConfirmTransaction(c, tx, signers, { commitment: "confirmed" }), "deploy");
  console.log(`deployed ${program.publicKey.toBase58()}: ${sig}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
