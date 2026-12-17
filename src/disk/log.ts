// The replica's records on disk (PLAN.md 6): an append-only file of frames - 4 bytes length, the first 8 bytes of the
// payload's SHA-256, the payload. A crash can leave a torn frame at the end; reading stops at the first frame that does
// not check out and the file is cut back to the last whole one. Every frame is a record with its proof, or a stub.
import { createHash } from "node:crypto";
import { Reader, Writer, equalBytes } from "../enc.js";
import type { RecordProof, Stub } from "../batch.js";
import type { DiskFs } from "./fs.js";

export type LogItem = { kind: "record"; bytes: Uint8Array; proof: RecordProof } | { kind: "stub"; stub: Stub };

const sha8 = (b: Uint8Array) => createHash("sha256").update(b).digest().subarray(0, 8);

function writeProof(w: Writer, p: RecordProof) {
  w.bytes(p.headerBytes).raw(p.sig).uint(p.leafIndex).uint(p.path.length);
  for (const h of p.path) w.raw(h);
}
/** 0.6: the records of one batch share its header and signature (one copy per batch read, not per record), and a proof's
 * path is one array with a view per node. */
function readProof(r: Reader, batches: Map<string, { headerBytes: Uint8Array; sig: Uint8Array }>): RecordProof {
  const h = r.bytes(1024);
  const s = r.raw(64);
  const key = Buffer.from(s.buffer, s.byteOffset, s.byteLength).toString("latin1");
  let b = batches.get(key);
  if (!b || !equalBytes(b.headerBytes, h)) {
    b = { headerBytes: h.slice(), sig: s.slice() };
    batches.set(key, b);
  }
  const leafIndex = r.uint();
  const n = r.uint();
  if (n > 64) throw new Error("bad proof");
  const flat = r.raw(32 * n).slice();
  const path: Uint8Array[] = [];
  for (let i = 0; i < n; i++) path.push(flat.subarray(32 * i, 32 * i + 32));
  return { headerBytes: b.headerBytes, sig: b.sig, leafIndex, path };
}

export function encodeItem(it: LogItem): Uint8Array {
  const w = new Writer();
  if (it.kind === "record") {
    w.uint(1);
    writeProof(w, it.proof);
    w.bytes(it.bytes);
  } else {
    w.uint(2);
    writeProof(w, it.stub.proof);
    w.raw(it.stub.leaf);
  }
  const payload = w.done();
  const head = Buffer.alloc(12);
  head.writeUInt32LE(payload.length, 0);
  Buffer.from(sha8(payload)).copy(head, 4);
  return Buffer.concat([head, payload]);
}

/** Every whole frame of a log file from `from` on, and where the whole part ends. */
export function decodeLog(buf: Uint8Array, from = 0): { items: LogItem[]; end: number } {
  const items: LogItem[] = [];
  const batches = new Map<string, { headerBytes: Uint8Array; sig: Uint8Array }>();
  let at = from;
  while (at + 12 <= buf.length) {
    const len = Buffer.from(buf.buffer, buf.byteOffset + at, 4).readUInt32LE(0);
    if (len > 64 * 1024 * 1024 || at + 12 + len > buf.length) break;
    const payload = buf.subarray(at + 12, at + 12 + len);
    if (Buffer.compare(sha8(payload), Buffer.from(buf.subarray(at + 4, at + 12))) !== 0) break;
    try {
      const r = new Reader(payload);
      const kind = r.uint();
      const proof = readProof(r, batches);
      if (kind === 1) items.push({ kind: "record", proof, bytes: r.bytes(16 * 1024 * 1024).slice() });
      else if (kind === 2) items.push({ kind: "stub", stub: { proof, leaf: r.raw(32).slice() } });
      else break;
    } catch {
      break;
    }
    at += 12 + len;
  }
  return { items, end: at };
}

/** The next whole frame after a damaged one at `bad`: where that one says it ends, else the first that checks out. */
function nextFrame(buf: Uint8Array, bad: number): number | undefined {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
  const whole = (at: number, max: number) => {
    if (at + 12 > b.length) return false;
    const len = b.readUInt32LE(at);
    // the smallest payload holds a signature and a leaf: 96 bytes and more (a run of zeros is no frame)
    return len >= 96 && len <= max && at + 12 + len <= b.length && sha8(b.subarray(at + 12, at + 12 + len)).equals(b.subarray(at + 4, at + 12));
  };
  if (bad + 12 <= b.length) {
    const jump = bad + 12 + b.readUInt32LE(bad);
    if (whole(jump, 64 * 1024 * 1024)) return jump;
  }
  for (let at = bad + 1; at + 12 <= b.length; at++) if (whole(at, 1024 * 1024)) return at;
  return undefined;
}

/** Reads a log. A torn tail (a crash while appending) is cut off the file. Damage with whole frames after it (a bad disk)
 * is another matter: every whole frame is kept, the file as it was is put aside as `<file>.damaged`, and the log is
 * written again from the whole frames. `missing`: there is no log at all. */
export async function readLog(fs: DiskFs, file: string): Promise<{ items: LogItem[]; cut: number; damaged: boolean; missing: boolean }> {
  let buf: Uint8Array;
  try {
    buf = await fs.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { items: [], cut: 0, damaged: false, missing: true };
    throw e;
  }
  const { items, end } = decodeLog(buf);
  if (end === buf.length) return { items, cut: 0, damaged: false, missing: false };
  const good = [buf.subarray(0, end)];
  for (let at = nextFrame(buf, end); at !== undefined; ) {
    const more = decodeLog(buf, at);
    for (const x of more.items) items.push(x);
    if (more.end > at) good.push(buf.subarray(at, more.end));
    at = more.end < buf.length ? nextFrame(buf, more.end) : undefined;
  }
  const kept = good.reduce((n, g) => n + g.length, 0);
  if (good.length === 1) await fs.truncate(file, end);
  else {
    await fs.writeDurable(`${file}.damaged`, buf);
    await fs.writeDurable(file, Buffer.concat(good));
  }
  return { items, cut: buf.length - kept, damaged: good.length > 1, missing: false };
}

/** Appends frames and makes them durable before returning. */
export async function appendLog(fs: DiskFs, file: string, items: readonly LogItem[]): Promise<void> {
  if (!items.length) return;
  await fs.appendDurable(file, Buffer.concat(items.map(encodeItem)));
}
