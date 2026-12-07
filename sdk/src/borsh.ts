// Minimal borsh writer and reader: only the types this program uses.
import { PublicKey } from "@solana/web3.js";

export class Writer {
  private parts: number[] = [];
  u8(v: number) { this.parts.push(v & 0xff); return this; }
  bool(v: boolean) { return this.u8(v ? 1 : 0); }
  u16(v: number) { return this.int(BigInt(v), 2, false); }
  u32(v: number) { return this.int(BigInt(v), 4, false); }
  i32(v: number) { return this.int(BigInt(v), 4, true); }
  u64(v: bigint) { return this.int(v, 8, false); }
  i64(v: bigint) { return this.int(v, 8, true); }
  bytes(b: Uint8Array) { for (const x of b) this.parts.push(x); return this; }
  pubkey(p: PublicKey) { return this.bytes(p.toBytes()); }
  option<T>(v: T | undefined | null, write: (w: Writer, v: T) => void) {
    if (v === undefined || v === null) return this.u8(0);
    this.u8(1);
    write(this, v);
    return this;
  }
  private int(v: bigint, size: number, signed: boolean) {
    const bits = BigInt(size * 8);
    const min = signed ? -(1n << (bits - 1n)) : 0n;
    const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
    if (v < min || v > max) throw new RangeError(`${v} does not fit in ${size} bytes`);
    let x = v < 0n ? (1n << bits) + v : v;
    for (let i = 0; i < size; i++) { this.parts.push(Number(x & 0xffn)); x >>= 8n; }
    return this;
  }
  toBytes(): Uint8Array { return Uint8Array.from(this.parts); }
}

export class Reader {
  private o = 0;
  constructor(private b: Uint8Array) {}
  skip(n: number) { this.o += n; return this; }
  u8() { return this.b[this.o++]; }
  bool() { return this.u8() !== 0; }
  u16() { return Number(this.int(2, false)); }
  u32() { return Number(this.int(4, false)); }
  i32() { return Number(this.int(4, true)); }
  u64() { return this.int(8, false); }
  i64() { return this.int(8, true); }
  bytes(n: number) { const s = this.b.slice(this.o, this.o + n); this.o += n; return s; }
  pubkey() { return new PublicKey(this.bytes(32)); }
  private int(size: number, signed: boolean): bigint {
    if (this.o + size > this.b.length) throw new RangeError("read past end of buffer");
    let x = 0n;
    for (let i = size - 1; i >= 0; i--) x = (x << 8n) | BigInt(this.b[this.o + i]);
    this.o += size;
    const bits = BigInt(size * 8);
    if (signed && x >= 1n << (bits - 1n)) x -= 1n << bits;
    return x;
  }
}

export const hexToBytes = (h: string) => Uint8Array.from(h.replace(/^0x/, "").match(/../g)!.map((x) => parseInt(x, 16)));
export const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
