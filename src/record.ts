// Records of format 1 (SPEC.md section 2): immutable operations of one actor, encoded canonically so that hashing and
// signing see one byte string per record. decodeRecord accepts only what encodeRecord would write.
import { createHash } from "node:crypto";
import { Reader, SyncFormatError, Writer, compareBytes, equalBytes, intern } from "./enc.js";

export const KINDS = ["put", "delete", "resolve", "prune", "acl", "cutoff", "close"] as const;
export type Kind = (typeof KINDS)[number];

/** A version reference: the actor that made it and its counter. */
export interface Ref {
  replicaId: Uint8Array;
  epoch: Uint8Array;
  counter: number;
}
/** A reference to one exact record: its id and the SHA-256 of its encoding (two clones can share an id). */
export interface VRef extends Ref {
  hash: Uint8Array;
}
export interface Chunk {
  len: number;
  sha: Uint8Array;
}
export interface Copy {
  path: string;
  of: VRef;
}
export interface SyncRecord {
  kind: Kind;
  replicaId: Uint8Array;
  epoch: Uint8Array;
  counter: number;
  path?: string;
  type?: "file" | "dir";
  size?: number;
  mtime?: number;
  exec?: boolean;
  sha256?: Uint8Array;
  chunks?: Chunk[];
  vector?: Ref[];
  parents?: VRef[];
  winner?: VRef;
  copies?: Copy[];
  subject?: Uint8Array;
  /** Bits of RIGHTS. */
  rights?: number;
  until?: number;
  limit?: number;
  subjectEpoch?: Uint8Array;
}

export const RIGHTS = { read: 1, write: 2, relay: 4, owner: 8 } as const;
export const MAX_CHUNK = 256 * 1024;
export const MAX_PATH_BYTES = 4096;
/** The largest time a record may carry (ms since 1970): the last moment a JavaScript Date can show. */
export const MAX_TIME = 8_640_000_000_000_000;
/** The largest encoded record taken from anyone (a file of tens of GiB fits: its chunk list is ~36 bytes a chunk). */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;
/** Upper bounds per list field. */
export const MAX_ITEMS = { chunks: 1 << 20, vector: 1 << 16, parents: 4096, copies: 4096 } as const;

const T = { kind: 1, replicaId: 2, epoch: 3, counter: 4, path: 5, type: 6, size: 7, mtime: 8, flags: 9, sha256: 10, chunks: 11, vector: 12, parents: 13, winner: 14, copies: 15, subject: 16, rights: 17, until: 18, limit: 19, subjectEpoch: 20 } as const;
type Field = keyof typeof T;
const BASE: Field[] = ["kind", "replicaId", "epoch", "counter"];
/** The fields each kind may carry, and of those the non-uint ones that must be present. */
const ALLOWED: Record<Kind, Field[]> = {
  put: [...BASE, "path", "type", "size", "mtime", "flags", "sha256", "chunks", "vector"],
  delete: [...BASE, "path", "type", "vector"],
  resolve: [...BASE, "path", "type", "size", "mtime", "flags", "sha256", "chunks", "vector", "parents", "winner", "copies"],
  prune: [...BASE, "path", "parents"],
  acl: [...BASE, "subject", "rights", "until", "vector"],
  cutoff: [...BASE, "subject", "limit", "subjectEpoch"],
  close: [...BASE, "subject", "limit", "subjectEpoch"],
};
const REQUIRED: Record<Kind, Field[]> = {
  put: ["path", "vector"],
  delete: ["path", "vector"],
  resolve: ["path", "vector", "parents", "winner"],
  prune: ["path", "parents"],
  acl: ["subject", "vector"],
  cutoff: ["subject", "subjectEpoch"],
  close: ["subjectEpoch"],
};

const bad = (code: string, msg?: string): never => {
  throw new SyncFormatError(code, msg);
};
const isBytes = (b: unknown, n: number) => b instanceof Uint8Array && b.length === n;
const isUint = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const utf8len = (s: string) => Buffer.byteLength(s, "utf8");

/** A path of format 1: relative, `/`-separated, no empty, `.` or `..` segment, no NUL, NFC, at most 4096 bytes. */
export function checkPath(p: string): void {
  if (typeof p !== "string" || p.length === 0) bad("bad_path", "empty path");
  if (p.normalize("NFC") !== p) bad("bad_path", "a path must be NFC");
  if (utf8len(p) > MAX_PATH_BYTES) bad("bad_path", "path too long");
  if (p.includes("\0")) bad("bad_path", "NUL in a path");
  for (const s of p.split("/")) if (s === "" || s === "." || s === "..") bad("bad_path", `bad segment in ${JSON.stringify(p)}`);
}

const refKey = (r: Ref) => new Writer().raw(r.replicaId).raw(r.epoch).uint(r.counter).done();
const actorKey = (r: Ref) => new Writer().raw(r.replicaId).raw(r.epoch).done();
const vrefKey = (r: VRef) => new Writer().raw(r.replicaId).raw(r.epoch).uint(r.counter).raw(r.hash).done();
const checkVRef = (r: VRef | undefined, what: string) => {
  checkRef(r, what);
  if (!isBytes(r!.hash, 32)) bad("bad_ref", `bad ${what} hash`);
};
const checkRef = (r: Ref | undefined, what: string) => {
  if (!r || !isBytes(r.replicaId, 32) || !isBytes(r.epoch, 16) || !isUint(r.counter) || r.counter < 1) bad("bad_ref", `bad ${what}`);
};

/** Throws SyncFormatError unless `r` is a valid record of format 1. */
export function checkRecord(r: SyncRecord): void {
  if (!KINDS.includes(r.kind)) bad("bad_kind", String(r.kind));
  if (!isBytes(r.replicaId, 32)) bad("bad_record", "replicaId must be 32 bytes");
  if (!isBytes(r.epoch, 16)) bad("bad_record", "epoch must be 16 bytes");
  if (!isUint(r.counter) || r.counter < 1) bad("bad_record", "counter must be >= 1");
  const has = present(r);
  for (const f of has) if (!ALLOWED[r.kind].includes(f)) bad("bad_field", `${r.kind} has no ${f}`);
  for (const f of REQUIRED[r.kind]) if (!has.includes(f)) bad("missing_field", `${r.kind} needs ${f}`);
  if (r.path !== undefined) checkPath(r.path);
  for (const f of ["size", "mtime", "rights", "until", "limit"] as const) if (r[f] !== undefined && !isUint(r[f])) bad("bad_uint", f);
  for (const f of ["mtime", "until"] as const) if ((r[f] ?? 0) > MAX_TIME) bad("bad_time", `${f} past the last time a Date can show`);
  for (const f of ["chunks", "vector", "parents", "copies"] as const) if ((r[f]?.length ?? 0) > MAX_ITEMS[f]) bad("too_long", `too many ${f}`);
  if (r.rights !== undefined && r.rights & ~15) bad("bad_record", "unknown rights bits");
  if (r.subject !== undefined && !isBytes(r.subject, 32)) bad("bad_record", "subject must be 32 bytes");
  if (r.subjectEpoch !== undefined && !isBytes(r.subjectEpoch, 16)) bad("bad_record", "subjectEpoch must be 16 bytes");
  if (r.sha256 !== undefined && !isBytes(r.sha256, 32)) bad("bad_record", "sha256 must be 32 bytes");

  if (r.kind === "put" || r.kind === "delete" || r.kind === "resolve") {
    if (r.type !== "file" && r.type !== "dir") bad("bad_record", "type must be file or dir");
  }
  if (r.kind === "put" || r.kind === "resolve") {
    const size = r.size ?? 0;
    if (r.type === "dir") {
      if (size || r.exec || r.sha256 || r.chunks?.length) bad("bad_record", "a dir has no size, flags, sha256 or chunks");
    } else {
      if (!r.sha256) bad("missing_field", "a file needs sha256");
      const chunks = r.chunks ?? [];
      if ((size > 0) !== chunks.length > 0) bad("bad_record", "chunks exactly when size > 0");
      let sum = 0;
      for (const c of chunks) {
        if (!isUint(c.len) || c.len < 1 || c.len > MAX_CHUNK || !isBytes(c.sha, 32)) bad("bad_record", "bad chunk");
        sum += c.len;
      }
      if (sum !== size) bad("bad_record", "chunk lengths must add up to size");
    }
  }
  if (r.vector) {
    for (const v of r.vector) checkRef(v, "vector entry");
    for (let i = 1; i < r.vector.length; i++) if (compareBytes(actorKey(r.vector[i - 1]!), actorKey(r.vector[i]!)) >= 0) bad("bad_order", "vector must be sorted by actor, one entry each");
    if (r.kind === "put" || r.kind === "delete" || r.kind === "acl" || r.kind === "resolve") {
      const self = r.vector.find((v) => equalBytes(v.replicaId, r.replicaId) && equalBytes(v.epoch, r.epoch));
      if (!self || self.counter !== r.counter) bad("bad_record", "a new version's vector holds its author at the record's counter");
    }
  }
  if (r.kind === "prune") {
    const ps = r.parents!;
    for (const p of ps) checkVRef(p, "pruned version");
    for (let i = 1; i < ps.length; i++) if (compareBytes(vrefKey(ps[i - 1]!), vrefKey(ps[i]!)) >= 0) bad("bad_order", "pruned versions must be sorted and unique");
  }
  if (r.kind === "resolve") {
    const ps = r.parents!;
    if (ps.length < 2) bad("bad_record", "a resolve has at least 2 parents");
    for (const p of ps) checkVRef(p, "parent");
    for (let i = 1; i < ps.length; i++) if (compareBytes(vrefKey(ps[i - 1]!), vrefKey(ps[i]!)) >= 0) bad("bad_order", "parents must be sorted and unique");
    checkVRef(r.winner, "winner");
    const cs = r.copies ?? [];
    for (const c of cs) {
      checkPath(c.path);
      checkVRef(c.of, "copy source");
    }
    for (let i = 1; i < cs.length; i++) if (compareBytes(Buffer.from(cs[i - 1]!.path), Buffer.from(cs[i]!.path)) >= 0) bad("bad_order", "copies must be sorted by path, unique");
  }
}

/** The fields of `r` that are present after dropping zero values. */
function present(r: SyncRecord): Field[] {
  const out: Field[] = [...BASE];
  const nz = (v: unknown) => v !== undefined && v !== 0 && v !== false && !(Array.isArray(v) && v.length === 0) && !(v instanceof Uint8Array && v.length === 0) && v !== "";
  if (nz(r.path)) out.push("path");
  if (r.type !== undefined) out.push("type");
  if (nz(r.size)) out.push("size");
  if (nz(r.mtime)) out.push("mtime");
  if (r.exec) out.push("flags");
  if (nz(r.sha256)) out.push("sha256");
  if (nz(r.chunks)) out.push("chunks");
  if (nz(r.vector)) out.push("vector");
  if (nz(r.parents)) out.push("parents");
  if (r.winner) out.push("winner");
  if (nz(r.copies)) out.push("copies");
  if (nz(r.subject)) out.push("subject");
  if (nz(r.rights)) out.push("rights");
  if (nz(r.until)) out.push("until");
  if (nz(r.limit)) out.push("limit");
  if (nz(r.subjectEpoch)) out.push("subjectEpoch");
  return out;
}

const writeRef = (w: Writer, r: Ref) => w.raw(r.replicaId).raw(r.epoch).uint(r.counter);
const writeVRef = (w: Writer, r: VRef) => writeRef(w, r).raw(r.hash);

/** The canonical bytes of a record (SPEC.md section 2). Throws SyncFormatError for an invalid one. */
export function encodeRecord(r: SyncRecord): Uint8Array {
  checkRecord(r);
  const w = new Writer();
  const has = new Set(present(r));
  w.uint(T.kind).uint(KINDS.indexOf(r.kind) + 1);
  w.uint(T.replicaId).bytes(r.replicaId);
  w.uint(T.epoch).bytes(r.epoch);
  w.uint(T.counter).uint(r.counter);
  if (has.has("path")) w.uint(T.path).string(r.path!);
  if (has.has("type")) w.uint(T.type).uint(r.type === "file" ? 1 : 2);
  if (has.has("size")) w.uint(T.size).uint(r.size!);
  if (has.has("mtime")) w.uint(T.mtime).uint(r.mtime!);
  if (has.has("flags")) w.uint(T.flags).uint(1);
  if (has.has("sha256")) w.uint(T.sha256).bytes(r.sha256!);
  if (has.has("chunks")) {
    w.uint(T.chunks).uint(r.chunks!.length);
    for (const c of r.chunks!) w.uint(c.len).raw(c.sha);
  }
  if (has.has("vector")) {
    w.uint(T.vector).uint(r.vector!.length);
    for (const v of r.vector!) writeRef(w, v);
  }
  if (has.has("parents")) {
    w.uint(T.parents).uint(r.parents!.length);
    for (const v of r.parents!) writeVRef(w, v);
  }
  if (has.has("winner")) writeVRef(w.uint(T.winner), r.winner!);
  if (has.has("copies")) {
    w.uint(T.copies).uint(r.copies!.length);
    for (const c of r.copies!) writeVRef(w.string(c.path), c.of);
  }
  if (has.has("subject")) w.uint(T.subject).bytes(r.subject!);
  if (has.has("rights")) w.uint(T.rights).uint(r.rights!);
  if (has.has("until")) w.uint(T.until).uint(r.until!);
  if (has.has("limit")) w.uint(T.limit).uint(r.limit!);
  if (has.has("subjectEpoch")) w.uint(T.subjectEpoch).bytes(r.subjectEpoch!);
  return w.done();
}

const MAX_LIST = 1 << 20;

/** Reads one record; rejects anything encodeRecord would not have written. */
export function decodeRecord(b: Uint8Array): SyncRecord {
  if (b.length > MAX_RECORD_BYTES) bad("too_long", "a record is at most 16 MiB");
  const rd = new Reader(b);
  const readRef = (): Ref => ({ replicaId: intern(rd.raw(32)), epoch: intern(rd.raw(16)), counter: rd.uint() });
  const readVRef = (): VRef => ({ ...readRef(), hash: rd.raw(32).slice() });
  const count = () => {
    const n = rd.uint();
    if (n === 0) bad("zero_field", "an empty list must be omitted");
    if (n > MAX_LIST) bad("too_long");
    return n;
  };
  const nonZero = (v: number) => (v === 0 ? bad("zero_field", "a zero value must be omitted") : v);
  const r: Partial<SyncRecord> = {};
  let last = 0;
  while (!rd.end) {
    const tag = rd.uint();
    if (tag <= last) bad("bad_order", "tags must increase");
    last = tag;
    switch (tag) {
      case T.kind: {
        const k = rd.uint();
        if (k < 1 || k > KINDS.length) bad("bad_kind", String(k));
        r.kind = KINDS[k - 1];
        break;
      }
      case T.replicaId: r.replicaId = intern(rd.bytesN(32)); break;
      case T.epoch: r.epoch = intern(rd.bytesN(16)); break;
      case T.counter: r.counter = rd.uint(); break;
      case T.path: r.path = rd.string(MAX_PATH_BYTES); if (!r.path) bad("zero_field"); break;
      case T.type: {
        const t = rd.uint();
        if (t !== 1 && t !== 2) bad("bad_record", t === 3 ? "links are not in format 1" : "unknown type");
        r.type = t === 1 ? "file" : "dir";
        break;
      }
      case T.size: r.size = nonZero(rd.uint()); break;
      case T.mtime: r.mtime = nonZero(rd.uint()); break;
      case T.flags: if (rd.uint() !== 1) bad("bad_record", "flags: only bit 0 exists"); r.exec = true; break;
      case T.sha256: r.sha256 = rd.bytesN(32).slice(); break;
      case T.chunks: {
        const n = count();
        r.chunks = [];
        for (let i = 0; i < n; i++) {
          const len = rd.uint();
          const sha = rd.raw(32);
          // a file of one chunk: its chunk hash is the file hash - one array for both
          r.chunks.push({ len, sha: n === 1 && r.sha256 && equalBytes(sha, r.sha256) ? r.sha256 : sha.slice() });
        }
        break;
      }
      case T.vector:
      case T.parents: {
        const n = count();
        if (tag === T.vector) {
          r.vector = [];
          for (let i = 0; i < n; i++) r.vector.push(readRef());
        } else {
          r.parents = [];
          for (let i = 0; i < n; i++) r.parents.push(readVRef());
        }
        break;
      }
      case T.winner: r.winner = readVRef(); break;
      case T.copies: {
        const n = count();
        r.copies = [];
        for (let i = 0; i < n; i++) r.copies.push({ path: rd.string(MAX_PATH_BYTES), of: readVRef() });
        break;
      }
      case T.subject: r.subject = rd.bytesN(32).slice(); break;
      case T.rights: r.rights = nonZero(rd.uint()); break;
      case T.until: r.until = nonZero(rd.uint()); break;
      case T.limit: r.limit = nonZero(rd.uint()); break;
      case T.subjectEpoch: r.subjectEpoch = rd.bytesN(16).slice(); break;
      default: bad("unknown_tag", `tag ${tag}`);
    }
  }
  if (r.kind === undefined || r.replicaId === undefined || r.epoch === undefined || r.counter === undefined) bad("missing_field", "kind, replicaId, epoch and counter are required");
  const rec = r as SyncRecord;
  checkRecord(rec);
  // the last word on canonical form: one record, one encoding
  if (!equalBytes(encodeRecord(rec), b)) bad("not_canonical");
  return rec;
}

/** SPEC.md 2: the id that makes equal resolutions from different machines equal. */
export function resolutionId(parents: readonly VRef[]): Uint8Array {
  const sorted = sortVRefs(parents);
  const w = new Writer().raw(new TextEncoder().encode("hromada-sync/1 resolution")).raw(new Uint8Array([0])).uint(sorted.length);
  for (const p of sorted) writeVRef(w, p);
  return new Uint8Array(createHash("sha256").update(w.done()).digest());
}

/** Sorts refs the canonical way for `parents` (by their encoding). */
export const sortRefs = (refs: readonly Ref[]): Ref[] => [...refs].sort((a, b) => compareBytes(refKey(a), refKey(b)));
/** Sorts exact references the canonical way for `parents` (by their encoding). */
export const sortVRefs = (refs: readonly VRef[]): VRef[] => [...refs].sort((a, b) => compareBytes(vrefKey(a), vrefKey(b)));
/** Whether two exact references name the same record. */
export const sameVRef = (a: VRef, b: VRef): boolean => a.counter === b.counter && equalBytes(a.replicaId, b.replicaId) && equalBytes(a.epoch, b.epoch) && equalBytes(a.hash, b.hash);
/** Sorts refs the canonical way for `vector` (by actor). */
export const sortVector = (refs: readonly Ref[]): Ref[] => [...refs].sort((a, b) => compareBytes(actorKey(a), actorKey(b)));
