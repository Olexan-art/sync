// The canonical binary encoding of format 1 (SPEC.md section 1): minimal LEB128 integers, length-prefixed bytes,
// UTF-8 strings that must already be NFC. A reader rejects every non-canonical form instead of normalising it, so one
// value has exactly one encoding - the base for hashing and signing records.

/** Bad input: not format 1, or not canonical. `code` says what was wrong. */
export class SyncFormatError extends Error {
  constructor(public readonly code: string, message = code) {
    super(message);
    this.name = "SyncFormatError";
  }
}

const MAX_UINT = Number.MAX_SAFE_INTEGER;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();
// TextEncoder would turn a lone surrogate into U+FFFD silently: refuse it instead
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export class Writer {
  private buf = new Uint8Array(256);
  private n = 0;
  private room(k: number) {
    if (this.n + k <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  uint(v: number): this {
    if (!Number.isSafeInteger(v) || v < 0) throw new SyncFormatError("bad_uint", `not a uint: ${v}`);
    this.room(8);
    // 2^53 does not fit 32-bit shifts: divide instead
    while (v >= 0x80) {
      this.buf[this.n++] = (v % 0x80) | 0x80;
      v = Math.floor(v / 0x80);
    }
    this.buf[this.n++] = v;
    return this;
  }
  raw(b: Uint8Array): this {
    this.room(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
    return this;
  }
  bytes(b: Uint8Array): this {
    return this.uint(b.length).raw(b);
  }
  string(s: string): this {
    if (s.normalize("NFC") !== s) throw new SyncFormatError("not_nfc", "a string must be in Unicode NFC");
    if (LONE_SURROGATE.test(s)) throw new SyncFormatError("bad_utf8", "a string must be well-formed UTF-16");
    return this.bytes(enc.encode(s));
  }
  done(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

export class Reader {
  private i = 0;
  constructor(private readonly b: Uint8Array) {}
  get end(): boolean {
    return this.i >= this.b.length;
  }
  get pos(): number {
    return this.i;
  }
  uint(): number {
    let v = 0;
    let mul = 1;
    for (let k = 0; ; k++) {
      if (this.i >= this.b.length) throw new SyncFormatError("truncated");
      if (k === 8) throw new SyncFormatError("bad_uint", "a uint takes at most 8 bytes");
      const x = this.b[this.i++]!;
      v += (x & 0x7f) * mul;
      if (!(x & 0x80)) {
        if (x === 0 && k > 0) throw new SyncFormatError("bad_uint", "a uint must be minimal");
        break;
      }
      mul *= 0x80;
    }
    if (v > MAX_UINT) throw new SyncFormatError("bad_uint", "a uint is at most 2^53 - 1");
    return v;
  }
  raw(n: number): Uint8Array {
    if (n > this.b.length - this.i) throw new SyncFormatError("truncated");
    const out = this.b.subarray(this.i, this.i + n);
    this.i += n;
    return out;
  }
  bytes(max = Number.POSITIVE_INFINITY): Uint8Array {
    const n = this.uint();
    if (n > max) throw new SyncFormatError("too_long");
    return this.raw(n);
  }
  bytesN(n: number): Uint8Array {
    const b = this.bytes(n);
    if (b.length !== n) throw new SyncFormatError("bad_length", `expected ${n} bytes, got ${b.length}`);
    return b;
  }
  string(max = Number.POSITIVE_INFINITY): string {
    let s: string;
    try {
      s = utf8.decode(this.bytes(max));
    } catch (e) {
      if (e instanceof SyncFormatError) throw e;
      throw new SyncFormatError("bad_utf8");
    }
    if (s.normalize("NFC") !== s) throw new SyncFormatError("not_nfc", "a string must be in Unicode NFC");
    return s;
  }
}

/** Bytewise comparison: negative, 0 or positive, like a sort comparator. */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && compareBytes(a, b) === 0;
}

export const hex = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
export const fromHex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "hex"));

/** 0.6: one shared copy of a short value that repeats across records (a replica id, an epoch): 20 000 records of one
 * actor hold one array, not 20 000. The values are never written to after decoding. Bounded: a peer sending records of
 * many made-up actors only empties it. */
const interned = new Map<string, Uint8Array>();
export function intern(b: Uint8Array): Uint8Array {
  const k = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");
  let v = interned.get(k);
  if (!v) {
    if (interned.size >= 4096) interned.clear();
    v = b.slice();
    interned.set(k, v);
  }
  return v;
}

/** A 32-byte hash as a 32-character key (half the size of its hex, and no hex to compute). */
export const key32 = (b: Uint8Array): string => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");

/** One shared copy of a hex string that repeats across a folder (a replica id, an epoch in an index vector). Bounded. */
const hexes = new Map<string, string>();
export function internHex(s: string): string {
  const v = hexes.get(s);
  if (v !== undefined) return v;
  if (hexes.size >= 4096) hexes.clear();
  hexes.set(s, s);
  return s;
}
