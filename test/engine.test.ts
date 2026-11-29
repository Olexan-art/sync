import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { hex } from "../src/enc.js";
import { replicaKey } from "../src/batch.js";
import { RIGHTS, decodeRecord, type Ref } from "../src/record.js";
import { Replica, SyncError, type ReplicaEvent } from "../src/replica.js";
import { viewDigest } from "../src/state.js";
import { checkInvariants } from "../src/invariants.js";
import { compare, merge } from "../src/vector.js";

const meshId = new TextEncoder().encode("mesh-1");
const folderId = new Uint8Array(16).fill(0x42);
const seed = (n: number) => new Uint8Array(32).fill(n);
const sha = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());
const file = (text: string, mtime: number) => ({ type: "file" as const, size: text.length, mtime, sha256: sha(text), chunks: [{ len: text.length, sha: sha(text) }] });

/** A folder owned by the first replica; the others get write rights from it. */
function folder(n: number, o: { grant?: boolean } = {}) {
  const keys = Array.from({ length: n }, (_, i) => replicaKey(seed(i + 1)));
  const owner = hex(keys[0]!.replicaId);
  const rs = keys.map((key, i) => new Replica({ meshId, folderId, owner, key, epoch: new Uint8Array(16).fill(i + 1) }));
  if (o.grant !== false) {
    for (const r of rs.slice(1)) rs[0]!.grant(r.principal, RIGHTS.read | RIGHTS.write);
    share(rs[0]!, ...rs.slice(1));
  }
  return rs;
}

/** Everything `from` holds goes to each of `to`. */
function share(from: Replica, ...to: Replica[]) {
  from.flush();
  for (const t of to) t.receiveRecords(from.records());
}
/** Everyone meets everyone until nothing new travels. */
function meshAll(rs: Replica[]) {
  for (let round = 0; round < 4; round++) for (const a of rs) share(a, ...rs.filter((b) => b !== a));
}
/** The view's digest, after checking the state's invariants. */
const digest = (r: Replica) => {
  assert.deepEqual(checkInvariants(r.folder, r.state()), []);
  return viewDigest(r.view());
};

const ref = (n: number, c: number): Ref => ({ replicaId: seed(n), epoch: new Uint8Array(16).fill(n), counter: c });

test("vectors: compare and merge", () => {
  assert.equal(compare([ref(1, 2)], [ref(1, 2)]), "equal");
  assert.equal(compare([ref(1, 1)], [ref(1, 2)]), "before");
  assert.equal(compare(merge([ref(1, 2)], [ref(2, 1)]), [ref(1, 2)]), "after");
  assert.equal(compare([ref(1, 2)], [ref(2, 1)]), "concurrent");
  assert.equal(compare([], [ref(2, 1)]), "before");
  assert.deepEqual(merge([ref(2, 1), ref(1, 5)], [ref(1, 3)]).map((r) => r.counter), [5, 1]);
});

test("two replicas, two edits at once: the same winner and one copy on both, settled by a resolve", () => {
  const [a, b] = folder(2);
  a!.write("doc.txt", file("base", 1000));
  share(a!, b!);
  a!.write("doc.txt", file("alpha", 2000));
  b!.write("doc.txt", file("beta", 3000));
  share(a!, b!);
  share(b!, a!);
  assert.equal(digest(a!), digest(b!));
  const v = a!.view();
  assert.deepEqual(v.get("doc.txt")!.sha256, sha("beta"), "the newer mtime wins");
  const copies = [...v.keys()].filter((p) => p.includes(".sync-conflict-"));
  assert.equal(copies.length, 1);
  assert.match(copies[0]!, /^doc\.sync-conflict-19700101-000002-[0-9a-f]{6}\.txt$/);
  assert.deepEqual(v.get(copies[0]!)!.sha256, sha("alpha"));
  assert.ok(v.get(copies[0]!)!.virtual);
  // both resolve independently: equal resolutions settle as one
  a!.resolveConflicts();
  b!.resolveConflicts();
  meshAll([a!, b!]);
  assert.equal(digest(a!), digest(b!));
  assert.equal(a!.state().conflicts.size, 0);
  const after = [...a!.view().values()].filter((e) => e.path.includes(".sync-conflict-"));
  assert.equal(after.length, 1);
  assert.ok(!after[0]!.virtual);
  // a later edit on top of the resolution is an ordinary new version
  b!.write("doc.txt", file("gamma", 4000));
  meshAll([a!, b!]);
  assert.deepEqual(a!.view().get("doc.txt")!.sha256, sha("gamma"));
  assert.equal(a!.state().conflicts.size, 0);
});

test("the outcome depends only on the set of versions: every arrival order, every pairwise resolution", () => {
  const rs = folder(4);
  const [a, b, c] = rs;
  a!.write("x.md", file("v0", 10));
  meshAll(rs);
  a!.write("x.md", file("from a", 100));
  b!.write("x.md", file("from b", 300));
  c!.write("x.md", file("from c", 200));
  for (const r of [a, b, c]) r!.flush();
  const batches = [a, b, c].map((r) => r!.records());
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const digests = new Set<string>();
  for (const p of perms) {
    const o = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(90)) });
    o.receiveRecords(rs[3]!.records());
    for (const i of p) o.receiveRecords(batches[i]!);
    digests.add(digest(o));
    assert.deepEqual(o.view().get("x.md")!.sha256, sha("from b"));
    assert.equal([...o.view().keys()].filter((k) => k.includes("sync-conflict")).length, 2, "one copy per losing version");
  }
  assert.equal(digests.size, 1);
  // a meets b and resolves, c meets b and resolves, then all meet: one state, still one copy per loser
  share(a!, b!);
  share(b!, a!);
  a!.resolveConflicts();
  share(c!, b!);
  share(b!, c!);
  c!.resolveConflicts();
  meshAll(rs);
  for (const r of rs) r.resolveConflicts();
  meshAll(rs);
  const final = new Set(rs.map(digest));
  assert.equal(final.size, 1);
  const v = a!.view();
  assert.deepEqual(v.get("x.md")!.sha256, sha("from b"));
  const copies = [...v.values()].filter((e) => e.path.includes("sync-conflict"));
  assert.equal(copies.length, 2);
  assert.deepEqual(copies.map((e) => hex(e.sha256!)).sort(), [hex(sha("from a")), hex(sha("from c"))].sort());
  assert.equal(a!.state().conflicts.size, 0);
});

test("same content is no conflict; an edit beats a delete; a folder beats a file", () => {
  const [a, b] = folder(2);
  a!.write("same.txt", file("hello", 5));
  b!.write("same.txt", file("hello", 9));
  a!.write("gone.txt", file("x", 1));
  meshAll([a!, b!]);
  a!.remove("gone.txt");
  b!.write("gone.txt", file("edited", 2));
  a!.write("thing", { type: "dir", mtime: 1 });
  b!.write("thing", file("a file", 50));
  meshAll([a!, b!]);
  const v = a!.view();
  assert.equal(a!.state().conflicts.has("same.txt"), false);
  assert.deepEqual(v.get("gone.txt")!.sha256, sha("edited"));
  assert.equal([...v.keys()].filter((k) => k.startsWith("gone.sync-conflict")).length, 0, "a delete leaves no copy");
  assert.equal(v.get("thing")!.type, "dir");
  assert.equal([...v.keys()].filter((k) => k.startsWith("thing.sync-conflict")).length, 1);
  assert.equal(digest(a!), digest(b!));
});

test("a third replica arriving after the copy was deleted is not stuck on it", () => {
  const [a, b, c] = folder(3);
  a!.write("r.txt", file("one", 1));
  share(a!, b!);
  a!.write("r.txt", file("two", 20));
  b!.write("r.txt", file("three", 10));
  meshAll([a!, b!]);
  a!.resolveConflicts();
  meshAll([a!, b!]);
  const copy = [...a!.view().keys()].find((k) => k.includes("sync-conflict"))!;
  a!.remove(copy);
  meshAll([a!, b!]);
  share(a!, c!);
  assert.equal(c!.view().has(copy), false);
  assert.equal(c!.state().conflicts.size, 0);
  assert.equal(digest(c!), digest(a!));
});

test("access: who may write is folder-wide and does not depend on arrival order", () => {
  const [a, b, c] = folder(3, { grant: false });
  assert.throws(() => b!.write("f", file("no", 1)), (e) => e instanceof SyncError && e.code === "not_allowed");
  a!.grant(b!.principal, RIGHTS.write);
  share(a!, b!);
  b!.write("from-b.txt", file("b", 1));
  b!.flush();
  // c gets b's record before the grant: not counted yet, then counted
  const bRecords = b!.records().filter((x) => !a!.records().some((y) => Buffer.compare(Buffer.from(y.bytes), Buffer.from(x.bytes)) === 0));
  c!.receiveRecords(bRecords);
  assert.equal(c!.view().has("from-b.txt"), false);
  share(a!, c!);
  assert.equal(c!.view().has("from-b.txt"), true);
  share(b!, a!);
  assert.equal(digest(a!), digest(c!));
});

test("revoke: what an honest replica accepted survives everywhere, nothing later does", () => {
  const [a, b, c] = folder(3);
  b!.write("f1", file("1", 1));
  meshAll([a!, b!, c!]);
  b!.write("f2", file("2", 2)); // only c sees this before the revocation
  share(b!, c!);
  c!.state();
  const events: ReplicaEvent[] = [];
  c!.on((e) => events.push(e));
  a!.revoke(b!.principal); // a knows f1 only
  share(a!, c!); // c learns, publishes its own cutoff covering f2
  assert.ok(events.some((e) => e.type === "cutoff"));
  b!.write("f3", file("3", 3)); // after the revocation
  meshAll([a!, b!, c!]);
  for (const r of [a!, c!]) {
    const v = r.view();
    assert.ok(v.has("f1") && v.has("f2"), "accepted before the revocation: kept");
    assert.ok(!v.has("f3"), "after it: not taken");
  }
  assert.equal(digest(a!), digest(c!));
});

test("close: an epoch ends where it was closed; a clone continuing it is refused", () => {
  const [a, b] = folder(2);
  const key = replicaKey(seed(2)); // b's key, as a clone would have it
  const clone = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch: new Uint8Array(16).fill(2), highWater: 0 });
  clone.receiveRecords(a!.records());
  b!.write("before.txt", file("ok", 1));
  b!.rotateEpoch();
  b!.write("after.txt", file("new epoch", 2));
  meshAll([a!, b!]);
  assert.ok(a!.view().has("before.txt") && a!.view().has("after.txt"));
  // the clone writes in the closed epoch, beyond the close
  for (let i = 0; i < 3; i++) clone.write(`clone-${i}.txt`, file(`c${i}`, 10 + i));
  share(clone, a!);
  const v = a!.view();
  assert.ok(![...v.keys()].some((k) => k.startsWith("clone-2")), "past the close: refused");
});

test("equivocation: two records with one id are noticed, and the view is the same whichever came first", () => {
  const [a] = folder(1);
  const key = replicaKey(seed(7));
  a!.grant(hex(key.replicaId), RIGHTS.write);
  a!.flush();
  const mk = () => {
    const r = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch: new Uint8Array(16).fill(7) });
    r.receiveRecords(a!.records());
    return r;
  };
  const one = mk();
  const two = mk();
  one.write("p.txt", file("one", 5));
  two.write("p.txt", file("two", 5));
  one.flush();
  two.flush();
  const order = (first: Replica, second: Replica) => {
    const o = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(99)) });
    const ev: ReplicaEvent[] = [];
    o.on((e) => ev.push(e));
    o.receiveRecords(a!.records());
    o.receiveRecords(first.records());
    o.receiveRecords(second.records());
    assert.ok(ev.some((e) => e.type === "equivocation"));
    return digest(o);
  };
  assert.equal(order(one, two), order(two, one));
});

test("snapshot: heads and policy only, verified record by record, the same state", () => {
  const [a, b] = folder(2);
  for (let i = 0; i < 30; i++) a!.write(`f${i % 5}.txt`, file(`v${i}`, i + 1));
  b!.write("b.txt", file("b", 1));
  meshAll([a!, b!]);
  a!.remove("f0.txt");
  a!.flush();
  const snap = a!.snapshot();
  assert.ok(snap.records.length < a!.records().length);
  const n = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(50)) });
  n.receiveRecords(snap.records);
  assert.equal(digest(n), digest(a!));
  assert.equal(n.view().has("f0.txt"), false);
});

test("high-water mark: persisted before use; a restart continues above it", () => {
  const [a] = folder(1);
  const marks: number[] = [];
  const key = replicaKey(seed(3));
  const epoch = new Uint8Array(16).fill(3);
  a!.grant(hex(key.replicaId), RIGHTS.write);
  a!.flush();
  const r = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch, headroom: 10, onHighWater: (h) => marks.push(h.highWater) });
  r.receiveRecords(a!.records());
  for (let i = 0; i < 12; i++) r.write(`f${i}`, file(`${i}`, i + 1));
  assert.deepEqual(marks, [10, 20]);
  const again = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch, highWater: marks.at(-1)! });
  again.receiveRecords(a!.records());
  assert.equal(again.write("next", file("n", 1)).counter, 21);
});

test("rollback: a restored replica closes its epoch at what peers saw and goes on without colliding", () => {
  const [a, b] = folder(2);
  for (let i = 0; i < 5; i++) b!.write(`b${i}`, file(`${i}`, i + 1));
  meshAll([a!, b!]);
  const actor = b!.actor;
  // b restored from an old backup: same key and epoch, an old high-water mark
  const restored = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(2)), epoch: actor.epoch, highWater: 1 });
  // it remembers nothing it wrote: only what others authored
  const mine = new Set(b!.records().filter((x) => decodeRecord(x.bytes).replicaId[0] === b!.replicaId[0]).map((x) => hex(x.bytes)));
  restored.receiveRecords(a!.records().filter((x) => !mine.has(hex(x.bytes))));
  assert.equal(restored.seen(actor), 0);
  const peerSaw = a!.seen(actor);
  assert.ok(peerSaw > 2, "a peer has seen more than the restored replica claims");
  restored.rotateEpoch(peerSaw);
  restored.write("after-restore", file("r", 9));
  const ev: ReplicaEvent[] = [];
  a!.on((e) => ev.push(e));
  share(restored, a!);
  assert.ok(!ev.some((e) => e.type === "equivocation"), "no counter was reused");
  assert.ok(a!.view().has("after-restore"));
  for (let i = 0; i < 5; i++) assert.ok(a!.view().has(`b${i}`));
});

test("resolutions never change the outcome: equal mtimes, five writers, resolved in many orders", () => {
  const summary = (r: Replica) => {
    const v = r.view();
    const copies = [...v.values()].filter((e) => e.path.includes("sync-conflict")).map((e) => hex(e.sha256!)).sort();
    return JSON.stringify({ win: hex(v.get("t.txt")!.sha256!), copies });
  };
  for (let trial = 0; trial < 6; trial++) {
    const rs = folder(5);
    rs[0]!.write("t.txt", file("base", 1));
    meshAll(rs);
    rs.forEach((r, i) => {
      r.write("t.txt", file(`writer ${i} trial ${trial}`, 777));
    });
    for (const r of rs) r.flush();
    // the reference: one replica that holds every version and resolves nothing
    const ref = new Replica({ meshId, folderId, owner: hex(rs[0]!.replicaId), key: replicaKey(seed(200)) });
    for (const r of rs) ref.receiveRecords(r.records());
    const want = summary(ref);
    // pairs meet and resolve in an order that depends on the trial
    const order = rs.map((_, i) => (i * (trial + 2)) % rs.length);
    for (let k = 0; k + 1 < order.length; k++) {
      const x = rs[order[k]!]!;
      const y = rs[order[k + 1]!]!;
      share(x, y);
      share(y, x);
      (trial % 2 ? x : y).resolveConflicts();
    }
    meshAll(rs);
    for (const r of rs) r.resolveConflicts();
    meshAll(rs);
    for (const r of rs) assert.equal(summary(r), want, `trial ${trial}`);
    assert.equal(new Set(rs.map(digest)).size, 1);
  }
});
