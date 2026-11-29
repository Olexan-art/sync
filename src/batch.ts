// Signed batches of format 1 (SPEC.md section 4): records of one actor with contiguous counters, a header carrying the
// RFC 9162 Merkle root, an ed25519 signature over a domain string and the header. A record kept alone later is checked
// with the header, the signature and its inclusion proof.
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { Reader, SyncFormatError, Writer, equalBytes } from "./enc.js";
import { inclusionPath, merkleRoot, verifyInclusion, verifyLeafHash } from "./merkle.js";
import { decodeRecord, encodeRecord, type SyncRecord } from "./record.js";

export const ENC = 1;
export const MAX_BATCH = 256;
/** The largest batch taken, all records together (one record may be up to 16 MiB, but not 256 of them). */
export const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const DOMAIN = new TextEncoder().encode("hromada-sync/1 batch\0");
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/** An ed25519 key of a replica: `replicaId` is its 32-byte public key. */
export interface ReplicaKey {
  replicaId: Uint8Array;
  /** The 32-byte seed; keep it secret. */
  seed: Uint8Array;
  priv: KeyObject;
}

export function replicaKey(seed: Uint8Array = randomBytes(32)): ReplicaKey {
  if (seed.length !== 32) throw new RangeError("an ed25519 seed is 32 bytes");
  const priv = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(priv).export({ format: "der", type: "spki" });
  return { replicaId: new Uint8Array(spki.subarray(SPKI_ED25519.length)), seed: new Uint8Array(seed), priv };
}

const keys = new Map<string, KeyObject>();
const pubKey = (replicaId: Uint8Array) => {
  const k = Buffer.from(replicaId).toString("hex");
  let key = keys.get(k);
  if (!key) {
    if (keys.size > 4096) keys.clear();
    key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, replicaId]), format: "der", type: "spki" });
    keys.set(k, key);
  }
  return key;
};

export interface BatchHeader {
  enc: number;
  meshId: Uint8Array;
  folderId: Uint8Array;
  replicaId: Uint8Array;
  epoch: Uint8Array;
  firstCounter: number;
  leafCount: number;
  root: Uint8Array;
}

export interface SignedBatch {
  header: BatchHeader;
  /** The canonical bytes of the header; what is hashed into batchId and signed. */
  headerBytes: Uint8Array;
  batchId: Uint8Array;
  sig: Uint8Array;
  /** The canonical bytes of each record, in counter order. */
  records: Uint8Array[];
}

/** A record checked on its own: the batch it came in, its place there and the audit path. */
export interface RecordProof {
  headerBytes: Uint8Array;
  sig: Uint8Array;
  leafIndex: number;
  path: Uint8Array[];
}

const bad = (code: string, msg?: string): never => {
  throw new SyncFormatError(code, msg);
};

export function encodeHeader(h: BatchHeader): Uint8Array {
  if (h.enc !== ENC) bad("bad_enc", `enc ${h.enc}`);
  if (h.meshId.length < 1 || h.meshId.length > 64) bad("bad_header", "meshId is 1..64 bytes");
  if (h.folderId.length !== 16 || h.replicaId.length !== 32 || h.epoch.length !== 16 || h.root.length !== 32) bad("bad_header", "field length");
  if (!Number.isSafeInteger(h.firstCounter) || h.firstCounter < 1) bad("bad_header", "firstCounter >= 1");
  if (!Number.isSafeInteger(h.leafCount) || h.leafCount < 1 || h.leafCount > MAX_BATCH) bad("bad_header", `leafCount 1..${MAX_BATCH}`);
  if (!Number.isSafeInteger(h.firstCounter + h.leafCount - 1)) bad("bad_header", "counter range");
  return new Writer()
    .uint(1).uint(h.enc)
    .uint(2).bytes(h.meshId)
    .uint(3).bytes(h.folderId)
    .uint(4).bytes(h.replicaId)
    .uint(5).bytes(h.epoch)
    .uint(6).uint(h.firstCounter)
    .uint(7).uint(h.leafCount)
    .uint(8).bytes(h.root)
    .done();
}

export function decodeHeader(b: Uint8Array): BatchHeader {
  const rd = new Reader(b);
  const tag = (t: number) => {
    if (rd.uint() !== t) bad("bad_header", `expected tag ${t}`);
  };
  tag(1);
  const enc = rd.uint();
  if (enc !== ENC) bad("bad_enc", `enc ${enc}`);
  tag(2);
  const meshId = rd.bytes(64).slice();
  tag(3);
  const folderId = rd.bytesN(16).slice();
  tag(4);
  const replicaId = rd.bytesN(32).slice();
  tag(5);
  const epoch = rd.bytesN(16).slice();
  tag(6);
  const firstCounter = rd.uint();
  tag(7);
  const leafCount = rd.uint();
  tag(8);
  const root = rd.bytesN(32).slice();
  if (!rd.end) bad("bad_header", "trailing bytes");
  const h = { enc, meshId, folderId, replicaId, epoch, firstCounter, leafCount, root };
  if (!equalBytes(encodeHeader(h), b)) bad("not_canonical");
  return h;
}

const sha256 = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());
const signed = (headerBytes: Uint8Array) => Buffer.concat([DOMAIN, headerBytes]);

/** Signs records of the key's actor: 1..256 of them, counters contiguous, all with the same epoch. */
export function signBatch(key: ReplicaKey, o: { meshId: Uint8Array; folderId: Uint8Array }, records: readonly SyncRecord[]): SignedBatch {
  if (records.length < 1 || records.length > MAX_BATCH) bad("bad_batch", `1..${MAX_BATCH} records`);
  const first = records[0]!;
  records.forEach((r, i) => {
    if (!equalBytes(r.replicaId, key.replicaId)) bad("bad_batch", "a record of another replica");
    if (!equalBytes(r.epoch, first.epoch)) bad("bad_batch", "records of two epochs");
    if (r.counter !== first.counter + i) bad("bad_batch", "counters must be contiguous");
  });
  const enc = records.map(encodeRecord);
  const header: BatchHeader = { enc: ENC, meshId: o.meshId, folderId: o.folderId, replicaId: key.replicaId, epoch: first.epoch, firstCounter: first.counter, leafCount: enc.length, root: merkleRoot(enc) };
  const headerBytes = encodeHeader(header);
  const sig = new Uint8Array(edSign(null, signed(headerBytes), key.priv));
  return { header, headerBytes, batchId: sha256(headerBytes), sig, records: enc };
}

/** Signatures already checked, keyed by the header and signature bytes: a batch forwarded record by record is verified
 * once, not once per record. A pure function of the bytes, so caching it is safe. */
const checked = new Map<string, boolean>();
const sigOk = (h: BatchHeader, headerBytes: Uint8Array, sig: Uint8Array) => {
  if (sig.length !== 64) return false;
  const k = Buffer.from(sig).toString("hex") + Buffer.from(headerBytes).toString("hex");
  const known = checked.get(k);
  if (known !== undefined) return known;
  let ok = false;
  try {
    ok = edVerify(null, signed(headerBytes), pubKey(h.replicaId), sig);
  } catch {
    ok = false;
  }
  if (checked.size > 65536) checked.clear();
  checked.set(k, ok);
  return ok;
};

/** Checks a whole batch for a folder; returns its records decoded, or throws SyncFormatError. */
export function verifyBatch(b: { headerBytes: Uint8Array; sig: Uint8Array; records: readonly Uint8Array[] }, o: { meshId: Uint8Array; folderId: Uint8Array }): { header: BatchHeader; batchId: Uint8Array; records: SyncRecord[] } {
  const h = decodeHeader(b.headerBytes);
  if (!equalBytes(h.meshId, o.meshId) || !equalBytes(h.folderId, o.folderId)) bad("wrong_folder", "a batch of another mesh or folder");
  if (!sigOk(h, b.headerBytes, b.sig)) bad("bad_signature");
  if (b.records.length !== h.leafCount) bad("bad_batch", "record count differs from leafCount");
  let total = 0;
  for (const r of b.records) total += r.length;
  if (total > MAX_BATCH_BYTES) bad("too_long", "a batch is at most 64 MiB");
  const records = b.records.map((bytes, i) => {
    const r = decodeRecord(bytes);
    if (!equalBytes(r.replicaId, h.replicaId) || !equalBytes(r.epoch, h.epoch)) bad("bad_batch", "a record of another actor");
    if (r.counter !== h.firstCounter + i) bad("bad_batch", "counters must be contiguous, in order, without repeats");
    return r;
  });
  if (!equalBytes(merkleRoot(b.records), h.root)) bad("bad_root");
  return { header: h, batchId: sha256(b.headerBytes), records };
}

/** The proof that lets record `i` of a batch be checked alone after its neighbours are gone. */
export function proveRecord(b: SignedBatch, i: number): RecordProof {
  return { headerBytes: b.headerBytes, sig: b.sig, leafIndex: i, path: inclusionPath(b.records, i) };
}

/** What compaction keeps of a dropped record: its Merkle leaf hash and proof. Without the body it still proves that the
 * author signed exactly this record under its id, so a clone's fork stays visible (SPEC 6). */
export interface Stub {
  leaf: Uint8Array;
  proof: RecordProof;
}

/** Checks a stub; returns the id it proves and its leaf hash, or throws SyncFormatError. */
export function verifyStub(s: Stub, o: { meshId: Uint8Array; folderId: Uint8Array }): { replicaId: Uint8Array; epoch: Uint8Array; counter: number; leaf: Uint8Array } {
  const h = decodeHeader(s.proof.headerBytes);
  if (!equalBytes(h.meshId, o.meshId) || !equalBytes(h.folderId, o.folderId)) bad("wrong_folder", "a batch of another mesh or folder");
  if (!sigOk(h, s.proof.headerBytes, s.proof.sig)) bad("bad_signature");
  if (!verifyLeafHash(s.leaf, s.proof.leafIndex, h.leafCount, s.proof.path, h.root)) bad("bad_proof");
  return { replicaId: h.replicaId, epoch: h.epoch, counter: h.firstCounter + s.proof.leafIndex, leaf: s.leaf };
}

/** Checks one record with its proof; returns it decoded, or throws SyncFormatError. */
export function verifyRecord(bytes: Uint8Array, p: RecordProof, o: { meshId: Uint8Array; folderId: Uint8Array }): SyncRecord {
  const h = decodeHeader(p.headerBytes);
  if (!equalBytes(h.meshId, o.meshId) || !equalBytes(h.folderId, o.folderId)) bad("wrong_folder", "a batch of another mesh or folder");
  if (!sigOk(h, p.headerBytes, p.sig)) bad("bad_signature");
  if (!verifyInclusion(bytes, p.leafIndex, h.leafCount, p.path, h.root)) bad("bad_proof");
  const r = decodeRecord(bytes);
  if (!equalBytes(r.replicaId, h.replicaId) || !equalBytes(r.epoch, h.epoch) || r.counter !== h.firstCounter + p.leafIndex) bad("bad_proof", "the record does not sit where the proof says");
  return r;
}
