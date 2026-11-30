import { strict as assert } from "node:assert";
import { createHash, sign } from "node:crypto";
import { test } from "node:test";
import {
  Reader,
  SyncFormatError,
  Writer,
  fromHex,
  hex,
} from "../src/enc.js";
import { decodeRecord, encodeRecord, resolutionId, sortVRefs, sortVector, type Ref, type SyncRecord, type VRef } from "../src/record.js";
import { inclusionPath, inclusionPaths, merkleRoot, verifyInclusion } from "../src/merkle.js";
import { decodeHeader, encodeHeader, proveRecord, replicaKey, signBatch, verifyBatch, verifyRecord } from "../src/batch.js";

const code = (c: string) => (e: unknown) => e instanceof SyncFormatError && e.code === c;
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

// ---------- primitives ----------

test("uint: minimal LEB128 round trip at the edges", () => {
  for (const v of [0, 1, 127, 128, 255, 16383, 16384, 2 ** 32, 2 ** 53 - 1]) {
    const b = new Writer().uint(v).done();
    const r = new Reader(b);
    assert.equal(r.uint(), v);
    assert.ok(r.end);
  }
  assert.equal(hex(new Writer().uint(300).done()), "ac02");
  assert.equal(new Writer().uint(2 ** 53 - 1).done().length, 8);
});

test("uint: non-minimal, too long and too big are rejected", () => {
  assert.throws(() => new Reader(fromHex("8000")).uint(), code("bad_uint")); // 0 in two bytes
  assert.throws(() => new Reader(fromHex("ff80")).uint(), code("truncated"));
  assert.throws(() => new Reader(fromHex("ffffffffffffffff7f")).uint(), code("bad_uint")); // 9 bytes
  assert.throws(() => new Reader(fromHex("ffffffffffffffff")).uint(), code("truncated"));
  assert.throws(() => new Reader(fromHex("8080808080808010")).uint(), code("bad_uint")); // 2^53
  assert.throws(() => new Writer().uint(-1), code("bad_uint"));
  assert.throws(() => new Writer().uint(2 ** 53), code("bad_uint"));
});

test("strings: NFC only, valid UTF-8 only, never normalised on read", () => {
  const nfd = "é"; // é decomposed
  assert.throws(() => new Writer().string(nfd), code("not_nfc"));
  const raw = new Writer().bytes(new TextEncoder().encode(nfd)).done();
  assert.throws(() => new Reader(raw).string(), code("not_nfc"));
  assert.throws(() => new Reader(fromHex("02c328")).string(), code("bad_utf8"));
  assert.throws(() => new Writer().string("a\uD800b"), code("bad_utf8"));
  assert.equal(new Reader(new Writer().string("é тест").done()).string(), "é тест");
});

// ---------- records ----------

const A = { replicaId: bytes(32, 0xaa), epoch: bytes(16, 0x01) };
const B = { replicaId: bytes(32, 0xbb), epoch: bytes(16, 0x02) };
const ref = (who: typeof A, counter: number): Ref => ({ ...who, counter });
const vref = (who: typeof A, counter: number, h = counter): VRef => ({ ...who, counter, hash: bytes(32, h) });

const file = (counter = 7): SyncRecord => ({
  kind: "put",
  ...A,
  counter,
  path: "docs/report.txt",
  type: "file",
  size: 70_000,
  mtime: 1_764_400_000_000,
  exec: true,
  sha256: bytes(32, 0x11),
  chunks: [{ len: 65_536, sha: bytes(32, 0x21) }, { len: 4464, sha: bytes(32, 0x22) }],
  vector: sortVector([ref(B, 3), ref(A, counter)]),
});

test("records: every kind round-trips byte for byte", () => {
  const samples: SyncRecord[] = [
    file(),
    { kind: "put", ...A, counter: 1, path: "empty.txt", type: "file", mtime: 5, sha256: bytes(32, 0x33), vector: [ref(A, 1)] },
    { kind: "put", ...A, counter: 2, path: "photos", type: "dir", mtime: 5, vector: [ref(A, 2)] },
    { kind: "delete", ...A, counter: 3, path: "old.txt", type: "file", vector: sortVector([ref(A, 3), ref(B, 9)]) },
    {
      kind: "resolve", ...A, counter: 4, path: "doc.txt", type: "file", mtime: 9, sha256: bytes(32, 0x55), size: 3, chunks: [{ len: 3, sha: bytes(32, 0x56) }],
      vector: sortVector([ref(A, 4), ref(B, 2)]),
      parents: sortVRefs([vref(A, 2), vref(B, 2)]),
      winner: vref(A, 2),
      copies: [{ path: "doc.sync-conflict-20261129-120000-abcdef.txt", of: vref(B, 2) }],
    },
    { kind: "prune", ...A, counter: 5, path: "x", parents: [vref(B, 1)] },
    { kind: "acl", ...A, counter: 6, subject: bytes(32, 0x44), rights: 3, until: 1_800_000_000_000, vector: [ref(A, 6)] },
    { kind: "cutoff", ...A, counter: 7, subject: B.replicaId, subjectEpoch: B.epoch, limit: 41 },
    { kind: "close", ...A, counter: 8, subjectEpoch: bytes(16, 9), limit: 8 },
    { kind: "close", ...A, counter: 9, subject: B.replicaId, subjectEpoch: B.epoch },
  ];
  for (const r of samples) {
    const b = encodeRecord(r);
    const back = decodeRecord(b);
    assert.deepEqual(encodeRecord(back), b, r.kind);
  }
});

test("records: golden encoding of a delete (pins format 1)", () => {
  const r: SyncRecord = { kind: "delete", ...A, counter: 3, path: "a/b", type: "dir", vector: [ref(A, 3)] };
  const b = encodeRecord(r);
  assert.equal(
    hex(b),
    "0102" + "0220" + "aa".repeat(32) + "0310" + "01".repeat(16) + "0403" + "0503612f62" + "0602" + "0c01" + "aa".repeat(32) + "01".repeat(16) + "03",
  );
});

test("records: zero values must be omitted, tags must increase, unknown tags fail", () => {
  const good = encodeRecord({ kind: "close", ...A, counter: 1, limit: 2, subjectEpoch: bytes(16, 9) });
  // limit = 0 written explicitly
  const zero = new Writer().uint(1).uint(7).uint(2).bytes(A.replicaId).uint(3).bytes(A.epoch).uint(4).uint(1).uint(19).uint(0).uint(20).bytes(bytes(16, 9)).done();
  assert.throws(() => decodeRecord(zero), code("zero_field"));
  // tags out of order: counter before epoch
  const order = new Writer().uint(1).uint(7).uint(2).bytes(A.replicaId).uint(4).uint(1).uint(3).bytes(A.epoch).done();
  assert.throws(() => decodeRecord(order), code("bad_order"));
  const unknown = new Uint8Array([...good, 21, 1]);
  assert.throws(() => decodeRecord(unknown), code("unknown_tag"));
  const trunc = good.subarray(0, good.length - 1);
  assert.throws(() => decodeRecord(trunc), (e) => e instanceof SyncFormatError);
});

test("records: rules of SPEC section 2 are enforced", () => {
  const f = file();
  assert.throws(() => encodeRecord({ ...f, path: "a/../b" }), code("bad_path"));
  assert.throws(() => encodeRecord({ ...f, path: "/abs" }), code("bad_path"));
  assert.throws(() => encodeRecord({ ...f, path: "a//b" }), code("bad_path"));
  assert.throws(() => encodeRecord({ ...f, size: 70_001 }), code("bad_record")); // chunks do not add up
  assert.throws(() => encodeRecord({ ...f, vector: [ref(B, 3), ref(A, 7)] }), code("bad_order"));
  assert.throws(() => encodeRecord({ ...f, vector: sortVector([ref(B, 3), ref(A, 6)]) }), code("bad_record")); // own counter
  assert.throws(() => encodeRecord({ ...f, type: "dir" }), code("bad_record"));
  assert.throws(() => encodeRecord({ ...f, subject: bytes(32, 1) }), code("bad_field"));
  assert.throws(() => encodeRecord({ kind: "acl", ...A, counter: 1 }), code("missing_field"));
  const res: SyncRecord = { kind: "resolve", ...A, counter: 4, path: "d", type: "dir", mtime: 1, vector: [ref(A, 4)], parents: sortVRefs([vref(A, 2), vref(B, 2)]), winner: vref(A, 2) };
  assert.doesNotThrow(() => encodeRecord(res));
  assert.throws(() => encodeRecord({ ...res, parents: [vref(A, 2)] }), code("bad_record"));
  assert.doesNotThrow(() => encodeRecord({ ...res, winner: vref(A, 1) })); // an origin, not necessarily a parent
  assert.throws(() => encodeRecord({ ...res, type: undefined }), code("bad_record"));
  assert.throws(() => encodeRecord({ kind: "acl", ...A, counter: 6, subject: bytes(32, 1), vector: [ref(A, 5)] }), code("bad_record"));
  const unsorted = sortVRefs([vref(A, 2), vref(B, 2)]).reverse();
  // two clones' records under one id are different parents
  assert.doesNotThrow(() => encodeRecord({ ...res, parents: sortVRefs([vref(A, 2, 1), vref(A, 2, 9)]), winner: vref(A, 2, 9) }));
  assert.throws(() => encodeRecord({ ...res, parents: unsorted }), code("bad_order"));
});

test("resolutionId: independent of the order parents are given in", () => {
  const x = resolutionId([vref(A, 2), vref(B, 5)]);
  const y = resolutionId([vref(B, 5), vref(A, 2)]);
  assert.deepEqual(x, y);
  assert.notDeepEqual(x, resolutionId([vref(A, 2), vref(B, 6)]));
  assert.notDeepEqual(x, resolutionId([vref(A, 2), vref(B, 5, 77)]), "another record under the same id");
});

// ---------- Merkle (RFC 9162) ----------

// The test vectors of Certificate Transparency (RFC 6962/9162): leaves "", 00, 10, 2021, 3031, 40414243,
// 5051525354555657, 606162636465666768696a6b6c6d6e6f and the roots of their first 1..8.
const CT_LEAVES = ["", "00", "10", "2021", "3031", "40414243", "5051525354555657", "606162636465666768696a6b6c6d6e6f"].map(fromHex);
const CT_ROOTS = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];

test("merkle: roots match the Certificate Transparency vectors", () => {
  for (let n = 1; n <= 8; n++) assert.equal(hex(merkleRoot(CT_LEAVES.slice(0, n))), CT_ROOTS[n - 1], `n = ${n}`);
  assert.equal(hex(merkleRoot([])), createHash("sha256").digest("hex"));
});

test("merkle: every proof of every size 1..70 verifies, and a wrong one does not", () => {
  const leaves = Array.from({ length: 70 }, (_, i) => new TextEncoder().encode(`leaf ${i}`));
  for (let n = 1; n <= 70; n++) {
    const set = leaves.slice(0, n);
    const root = merkleRoot(set);
    for (let i = 0; i < n; i++) {
      const p = inclusionPath(set, i);
      assert.ok(verifyInclusion(set[i]!, i, n, p, root), `n=${n} i=${i}`);
      if (n > 1) {
        assert.ok(!verifyInclusion(set[(i + 1) % n]!, i, n, p, root), "another leaf");
        assert.ok(!verifyInclusion(set[i]!, (i + 1) % n, n, p, root), "another index");
        if (p.length) assert.ok(!verifyInclusion(set[i]!, i, n, p.slice(1), root), "a short path");
      }
      // note: an audit path alone does not pin the tree size (a left-subtree path of 3 leaves also fits 4); the size
      // comes from the signed batch header, see "batch: a changed leafCount ..." below
    }
  }
});

test("merkle: a leaf cannot pose as an inner node (domain separation)", () => {
  // the second-preimage trick: offer the children of the left inner node as one "leaf" of a 2-leaf tree; without the
  // 0x00/0x01 prefixes this would verify against the root of the 4-leaf tree
  const set = CT_LEAVES.slice(0, 4);
  const root = merkleRoot(set);
  const p = inclusionPath(set, 0); // [leaf 1, node(2,3)]
  const lh = (d: Uint8Array) => createHash("sha256").update(Buffer.concat([Buffer.from([0]), d])).digest();
  const fake = Buffer.concat([lh(set[0]!), lh(set[1]!)]);
  assert.ok(!verifyInclusion(fake, 0, 2, [p[1]!], root));
  assert.ok(verifyInclusion(set[0]!, 0, 4, p, root));
});

// ---------- ed25519 and batches ----------

test("ed25519: node:crypto with our key import matches RFC 8032 test 1", () => {
  const k = replicaKey(fromHex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
  assert.equal(hex(k.replicaId), "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  assert.equal(
    hex(sign(null, Buffer.alloc(0), k.priv)),
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
});

const meshId = new TextEncoder().encode("mesh-test");
const folderId = bytes(16, 0xf0);
const scope = { meshId, folderId };

function actorRecords(key: ReturnType<typeof replicaKey>, epoch: Uint8Array, from: number, n: number): SyncRecord[] {
  return Array.from({ length: n }, (_, i) => ({
    kind: "put" as const,
    replicaId: key.replicaId,
    epoch,
    counter: from + i,
    path: `dir/file-${from + i}.txt`,
    type: "file" as const,
    size: 10,
    mtime: 1_764_400_000_000 + i,
    sha256: bytes(32, i & 0xff),
    chunks: [{ len: 10, sha: bytes(32, (i + 1) & 0xff) }],
    vector: [{ replicaId: key.replicaId, epoch, counter: from + i }],
  }));
}

test("batch: sign, verify, and every record alone with its proof after its neighbours are gone", () => {
  const key = replicaKey(bytes(32, 7));
  const epoch = bytes(16, 3);
  for (const n of [1, 2, 3, 17, 256]) {
    const b = signBatch(key, scope, actorRecords(key, epoch, 100, n));
    const v = verifyBatch(b, scope);
    assert.equal(v.records.length, n);
    assert.deepEqual(v.batchId, b.batchId);
    for (const i of [0, Math.floor(n / 2), n - 1]) {
      const r = verifyRecord(b.records[i]!, proveRecord(b, i), scope);
      assert.equal(r.counter, 100 + i);
    }
  }
});

test("batch: deterministic - the same records give the same bytes and signature", () => {
  const key = replicaKey(bytes(32, 9));
  const recs = actorRecords(key, bytes(16, 4), 1, 5);
  const a = signBatch(key, scope, recs);
  const b = signBatch(key, scope, recs);
  assert.deepEqual(a.headerBytes, b.headerBytes);
  assert.deepEqual(a.sig, b.sig);
  assert.deepEqual(decodeHeader(a.headerBytes), a.header);
});

test("batch: another folder or mesh, a bad signature, a gap, a repeat, a swap, a changed record all fail", () => {
  const key = replicaKey(bytes(32, 5));
  const epoch = bytes(16, 6);
  const b = signBatch(key, scope, actorRecords(key, epoch, 1, 4));
  assert.throws(() => verifyBatch(b, { meshId, folderId: bytes(16, 0xf1) }), code("wrong_folder"));
  assert.throws(() => verifyBatch(b, { meshId: new TextEncoder().encode("other"), folderId }), code("wrong_folder"));
  const sig = b.sig.slice();
  sig[0]! ^= 1;
  assert.throws(() => verifyBatch({ ...b, sig }, scope), code("bad_signature"));
  // a record replaced by one with another counter (a gap) or a repeated record
  const other = signBatch(key, scope, actorRecords(key, epoch, 1, 6));
  assert.throws(() => verifyBatch({ ...b, records: [b.records[0]!, b.records[1]!, other.records[4]!, b.records[3]!] }, scope), code("bad_batch"));
  assert.throws(() => verifyBatch({ ...b, records: [b.records[0]!, b.records[1]!, b.records[1]!, b.records[3]!] }, scope), code("bad_batch"));
  assert.throws(() => verifyBatch({ ...b, records: [b.records[1]!, b.records[0]!, b.records[2]!, b.records[3]!] }, scope), code("bad_batch"));
  assert.throws(() => verifyBatch({ ...b, records: b.records.slice(0, 3) }, scope), code("bad_batch"));
  // a record of the same counter with other content: decodes fine, the root differs
  const forged = encodeRecord({ ...decodeRecord(b.records[2]!), path: "evil.txt" });
  assert.throws(() => verifyBatch({ ...b, records: [b.records[0]!, b.records[1]!, forged, b.records[3]!] }, scope), code("bad_root"));
  assert.throws(() => verifyRecord(forged, proveRecord(b, 2), scope), code("bad_proof"));
  // another key cannot sign for this replica
  const thief = replicaKey(bytes(32, 6));
  assert.throws(() => signBatch(thief, scope, actorRecords(key, epoch, 1, 1)), code("bad_batch"));
});

test("batch: a changed leafCount or counter range breaks the signature (the size is signed, not taken from the proof)", () => {
  const key = replicaKey(bytes(32, 4));
  const b = signBatch(key, scope, actorRecords(key, bytes(16, 2), 10, 3));
  const p = proveRecord(b, 0);
  const grown = { ...decodeHeader(b.headerBytes), leafCount: 4 };
  assert.throws(() => verifyRecord(b.records[0]!, { ...p, headerBytes: encodeHeader(grown) }, scope), code("bad_signature"));
  const moved = { ...decodeHeader(b.headerBytes), firstCounter: 11 };
  assert.throws(() => verifyRecord(b.records[0]!, { ...p, headerBytes: encodeHeader(moved) }, scope), code("bad_signature"));
});

test("batch: two valid records with one recordId and different bytes are both verifiable - the clone proof", () => {
  const key = replicaKey(bytes(32, 8));
  const epoch = bytes(16, 1);
  const [r] = actorRecords(key, epoch, 50, 1);
  const one = signBatch(key, scope, [r!]);
  const two = signBatch(key, scope, [{ ...r!, path: "dir/elsewhere.txt" }]);
  const x = verifyRecord(one.records[0]!, proveRecord(one, 0), scope);
  const y = verifyRecord(two.records[0]!, proveRecord(two, 0), scope);
  assert.equal(x.counter, y.counter);
  assert.notDeepEqual(one.records[0], two.records[0]);
});

test("records: limits - the last time a Date can show, list sizes, record size", () => {
  const f = file();
  assert.throws(() => encodeRecord({ ...f, mtime: 8_640_000_000_000_001 }), code("bad_time"));
  assert.doesNotThrow(() => encodeRecord({ ...f, mtime: 8_640_000_000_000_000 }));
  assert.throws(() => decodeRecord(new Uint8Array(16 * 1024 * 1024 + 1)), code("too_long"));
  const many = Array.from({ length: 4097 }, (_, i) => vref(B, i + 1));
  assert.throws(() => encodeRecord({ kind: "prune", ...A, counter: 1, path: "x", parents: sortVRefs(many) }), code("too_long"));
});

test("0.6 merkle: inclusionPaths gives every leaf the same audit path as inclusionPath, and each verifies", () => {
  for (let n = 1; n <= 70; n++) {
    const leaves = Array.from({ length: n }, (_, i) => new TextEncoder().encode(`leaf ${i} of ${n}`));
    const all = inclusionPaths(leaves);
    const root = merkleRoot(leaves);
    for (let m = 0; m < n; m++) {
      assert.deepEqual(all[m], inclusionPath(leaves, m), `n=${n} m=${m}`);
      assert.ok(verifyInclusion(leaves[m]!, m, n, all[m]!, root));
    }
  }
});
