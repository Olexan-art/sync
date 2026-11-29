import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { hex } from "../src/enc.js";
import { replicaKey } from "../src/batch.js";
import { RIGHTS, decodeRecord, type Ref } from "../src/record.js";
import { Replica, SyncError, type ReplicaEvent } from "../src/replica.js";
import { COPY_NAME_BYTES, copyPath, viewDigest } from "../src/state.js";
import { signBatch, MAX_BATCH_BYTES } from "../src/batch.js";
import { MAX_AHEAD } from "../src/replica.js";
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
  assert.match(copies[0]!, /^doc\.sync-conflict-19700101-000002-[0-9a-f]{16}\.txt$/);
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

test("epochs: a new epoch links the old one and waits for it; a clone continuing the old epoch loses nothing", () => {
  const [a, b] = folder(2);
  const key = replicaKey(seed(2)); // b's key, as a clone would have it
  const clone = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch: new Uint8Array(16).fill(2) });
  clone.receiveRecords(a!.records());
  b!.write("before.txt", file("ok", 1));
  b!.rotateEpoch();
  b!.write("after.txt", file("new epoch", 2));
  meshAll([a!, b!]);
  assert.ok(a!.view().has("before.txt") && a!.view().has("after.txt"));
  // the clone writes in the old epoch: its records collide with b's (a fork) or go beyond - nothing is lost either way
  for (let i = 0; i < 3; i++) clone.write(`clone-${i}.txt`, file(`c${i}`, 10 + i));
  share(clone, a!);
  const v = a!.view();
  for (const p of ["before.txt", "after.txt", "clone-0.txt", "clone-1.txt", "clone-2.txt"]) assert.ok(v.has(p), p);
  // b's new epoch is not taken without the old one
  const c = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(30)) });
  b!.flush();
  const recs = b!.records().map((x) => ({ x, r: decodeRecord(x.bytes) }));
  c.receiveRecords(a!.records().filter((x) => decodeRecord(x.bytes).replicaId[0] !== b!.replicaId[0]));
  c.receiveRecords(recs.filter(({ r }) => Buffer.compare(Buffer.from(r.epoch), Buffer.from(b!.actor.epoch)) === 0).map(({ x }) => x));
  assert.equal(c.view().has("after.txt"), false, "waits for the epoch it continues");
  c.receiveRecords(recs.map(({ x }) => x));
  assert.equal(c.view().has("after.txt"), true);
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
  n.receiveStubs(snap.stubs);
  assert.equal(digest(n), digest(a!));
  assert.equal(n.view().has("f0.txt"), false);
});

test("a restart begins a new epoch: a version written after a restore from an old backup never hides one it did not see", () => {
  const [a, b] = folder(2);
  b!.write("doc.txt", file("v1", 1));
  meshAll([a!, b!]);
  b!.flush();
  const backup = b!.records();
  b!.write("doc.txt", file("v2 - reached a, then b's disk was restored", 2));
  share(b!, a!);
  // b restored from the backup, offline: it writes before meeting anyone
  const restored = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: b!.identity.key });
  restored.receiveRecords(backup);
  restored.write("doc.txt", file("v3 - written after the restore", 3));
  share(restored, a!);
  share(a!, restored);
  a!.resolveConflicts();
  meshAll([a!, restored]);
  const shas = [...a!.view().values()].map((e) => hex(e.sha256!));
  assert.ok(shas.includes(hex(sha("v2 - reached a, then b's disk was restored"))), "v2 survives as a copy");
  assert.ok(shas.includes(hex(sha("v3 - written after the restore"))));
  assert.equal(digest(a!), digest(restored));
});

test("rollback: a restored replica closes its epoch at what peers saw and goes on without colliding", () => {
  const [a, b] = folder(2);
  for (let i = 0; i < 5; i++) b!.write(`b${i}`, file(`${i}`, i + 1));
  meshAll([a!, b!]);
  const actor = b!.actor;
  // b restored from an old backup: same key and epoch, an old high-water mark
  const restored = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(2)), epoch: actor.epoch, counter: 2 });
  // it remembers nothing it wrote: only what others authored
  const mine = new Set(b!.records().filter((x) => decodeRecord(x.bytes).replicaId[0] === b!.replicaId[0]).map((x) => hex(x.bytes)));
  restored.receiveRecords(a!.records().filter((x) => !mine.has(hex(x.bytes))));
  assert.equal(restored.seen(actor), 0);
  const peerSaw = a!.seen(actor);
  assert.ok(peerSaw > 2, "a peer has seen more than the restored replica claims");
  restored.rotateEpoch();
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

// ---------- regressions found by the fuzz of stage 0.2 ----------

test("regression: an edit on a path in conflict resolves it first, so the losing version keeps its copy", () => {
  const [a, b] = folder(2);
  a!.write("p.txt", file("base", 1));
  meshAll([a!, b!]);
  a!.write("p.txt", file("mine", 5));
  b!.write("p.txt", file("theirs", 9));
  meshAll([a!, b!]);
  a!.write("p.txt", file("edited on top", 10)); // no explicit resolve before
  meshAll([a!, b!]);
  const shas = [...a!.view().values()].map((e) => hex(e.sha256!));
  assert.ok(shas.includes(hex(sha("mine"))), "the loser survives as a copy");
  assert.deepEqual(a!.view().get("p.txt")!.sha256, sha("edited on top"));
});

test("regression: copies are written before their resolve (a cutoff keeps a prefix)", () => {
  const [a, b] = folder(2);
  a!.write("q.txt", file("base", 1));
  meshAll([a!, b!]);
  a!.write("q.txt", file("one", 5));
  b!.write("q.txt", file("two", 9));
  meshAll([a!, b!]);
  const before = b!.identity.counter;
  b!.resolveConflicts();
  b!.flush();
  const mine = b!.records().map((x) => decodeRecord(x.bytes)).filter((r) => r.counter >= before && Buffer.compare(Buffer.from(r.epoch), Buffer.from(b!.actor.epoch)) === 0);
  const resolve = mine.find((r) => r.kind === "resolve")!;
  const copy = mine.find((r) => r.kind === "put" && r.path!.includes("sync-conflict"))!;
  assert.ok(copy.counter < resolve.counter);
});

test("regression: a fork stays visible after compaction (stubs), and both branches survive", () => {
  const [a] = folder(1);
  const key = replicaKey(seed(11));
  a!.grant(hex(key.replicaId), RIGHTS.write);
  a!.flush();
  const epoch = new Uint8Array(16).fill(11);
  const mk = () => {
    const r = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch });
    r.receiveRecords(a!.records());
    return r;
  };
  const one = mk();
  const two = mk();
  one.write("f.txt", file("branch one", 3)); // counter 1 in both branches
  two.write("g.txt", file("branch two", 3));
  one.write("f.txt", file("branch one again", 4)); // supersedes its own counter 1
  one.flush();
  // one restarts: compaction drops its counter-1 record, keeping a stub
  const snap = one.snapshot();
  assert.ok(snap.stubs.length > 0);
  const fresh = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key: replicaKey(seed(12)) });
  fresh.receiveRecords(snap.records);
  fresh.receiveStubs(snap.stubs);
  two.flush();
  fresh.receiveRecords(two.records());
  assert.ok(fresh.state().forks.size > 0, "the fork is proven by a stub and a record");
  assert.ok(fresh.view().has("g.txt"), "the other branch is not hidden");
});

test("regression: a replica that sees its own actor ahead of it starts a new epoch before writing", () => {
  const [a] = folder(1);
  const key = replicaKey(seed(13));
  a!.grant(hex(key.replicaId), RIGHTS.write);
  a!.flush();
  const epoch = new Uint8Array(16).fill(13);
  const one = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch });
  const two = new Replica({ meshId, folderId, owner: hex(a!.replicaId), key, epoch });
  for (const r of [one, two]) r.receiveRecords(a!.records());
  for (let i = 0; i < 3; i++) one.write(`x${i}`, file(`x${i}`, i + 1));
  one.flush();
  two.receiveRecords(one.records());
  const r = two.write("y", file("y", 9));
  assert.notDeepEqual(r.epoch, epoch, "a new epoch");
});

test("regression: a record waits for every lower counter of its actor, whatever order they arrive in", () => {
  const [a, b] = folder(2);
  a!.write("w.txt", file("base", 1));
  meshAll([a!, b!]);
  const before = a!.identity.counter;
  a!.write("w.txt", file("first", 2));
  a!.write("w.txt", file("second", 3));
  a!.flush();
  const late = a!.records().filter((x) => decodeRecord(x.bytes).counter >= before);
  const second = late.filter((x) => decodeRecord(x.bytes).counter === before + 1);
  const first = late.filter((x) => decodeRecord(x.bytes).counter === before);
  b!.receiveRecords(second);
  assert.deepEqual(b!.view().get("w.txt")!.sha256, sha("base"), "the later record waits for the gap");
  b!.receiveRecords(first);
  assert.deepEqual(b!.view().get("w.txt")!.sha256, sha("second"));
});

// ---------- review fixes ----------

test("owners: co-owners revoking each other (raw signed records) cannot make the policy go round", () => {
  const [g, a, b] = folder(3, { grant: false });
  g!.grant(a!.principal, RIGHTS.owner | RIGHTS.write);
  g!.grant(b!.principal, RIGHTS.owner | RIGHTS.write);
  meshAll([g!, a!, b!]);
  assert.throws(() => a!.revoke(b!.principal), (x) => x instanceof SyncError && x.code === "genesis_only");
  // bypass the check: a and b sign acl records revoking each other
  const raw = (who: Replica, subject: Replica) => {
    const { key, epoch, counter } = who.identity;
    return signBatch(key, { meshId, folderId }, [{ kind: "acl", replicaId: key.replicaId, epoch, counter, subject: subject.replicaId, vector: [{ replicaId: key.replicaId, epoch, counter }] }]);
  };
  const ab = raw(a!, b!);
  const ba = raw(b!, a!);
  for (const r of [g!, a!, b!]) {
    r.receive(ab);
    r.receive(ba);
  }
  for (const r of [g!, a!, b!]) {
    const p = r.state().policy;
    assert.ok(p.rounds < 10, `rounds ${p.rounds}`);
    assert.ok(p.owners.has(a!.principal) && p.owners.has(b!.principal), "only the first owner manages owners");
    assert.ok(!p.revoked.has(a!.principal) && !p.revoked.has(b!.principal));
  }
});

test("owners: the first owner demotes an owner to a plain writer; its later acl records do not count", () => {
  const [g, a, b] = folder(3, { grant: false });
  g!.grant(a!.principal, RIGHTS.owner | RIGHTS.write);
  g!.grant(b!.principal, RIGHTS.write);
  meshAll([g!, a!, b!]);
  g!.grant(a!.principal, RIGHTS.write);
  meshAll([g!, a!, b!]);
  const p = b!.state().policy;
  assert.ok(!p.owners.has(a!.principal) && p.demoted.has(a!.principal));
  assert.ok(a!.canWrite(), "still a writer");
  assert.throws(() => a!.revoke(b!.principal), (x) => x instanceof SyncError && x.code === "not_owner");
});

test("until: the state never reads a clock; an owner revokes expired grants with an ordinary revocation", () => {
  const [g, a] = folder(2, { grant: false });
  g!.grant(a!.principal, RIGHTS.write, 5_000);
  meshAll([g!, a!]);
  assert.ok(a!.canWrite(), "the grant counts whatever the time is");
  assert.deepEqual(g!.expireGrants(4_999), []);
  assert.deepEqual(g!.expireGrants(5_000), [a!.principal]);
  meshAll([g!, a!]);
  assert.ok(!a!.canWrite());
});

test("copy names fit a file system: 255 bytes a name, 4096 a path, valid at the last time a Date can show", () => {
  const fid = new Uint8Array(16).fill(1);
  const origin = { replicaId: seed(1), epoch: new Uint8Array(16), counter: 1, hash: new Uint8Array(32) };
  const long = "\u0439".repeat(120) + ".txt"; // 244 bytes
  const p = copyPath(fid, "dir/" + long, origin, 1_700_000_000_000);
  const name = p.slice(4);
  assert.ok(Buffer.byteLength(name) <= COPY_NAME_BYTES, String(Buffer.byteLength(name)));
  assert.ok(name.endsWith(".txt") && name.includes(".sync-conflict-"));
  const deep = Array.from({ length: 40 }, () => "d".repeat(100)).join("/") + "/f.txt";
  assert.ok(Buffer.byteLength(copyPath(fid, deep, origin, 1)) <= 4096);
  assert.doesNotMatch(copyPath(fid, "a.txt", origin, 8_640_000_000_000_000), /NaN/);
});

// ---------- 0.2.1 hardening ----------

test("a file already standing where a conflict copy goes does not swallow the losing version", () => {
  const [a, b] = folder(2);
  a!.write("p.txt", file("base", 1));
  meshAll([a!, b!]);
  a!.write("p.txt", file("from a", 5));
  b!.write("p.txt", file("from b", 9));
  meshAll([a!, b!]);
  const copy = [...a!.view().keys()].find((k) => k.includes("sync-conflict"))!;
  // someone puts another file exactly there before the conflict is resolved
  a!.write(copy, file("an unrelated file with that name", 3));
  meshAll([a!, b!]);
  a!.resolveConflicts();
  meshAll([a!, b!]);
  b!.resolveConflicts();
  meshAll([a!, b!]);
  const shas = [...a!.view().values()].map((x) => hex(x.sha256 ?? new Uint8Array()));
  for (const t of ["from a", "from b", "an unrelated file with that name"]) assert.ok(shas.includes(hex(sha(t))), t);
  assert.equal(digest(a!), digest(b!));
});

// adversarial: what a revoked device can and cannot do (SPEC 5.2, the guarantee's edge)
const rawCutoff = (who: Replica, target: Replica, limit: number) => {
  const { key, epoch, counter } = who.identity;
  return signBatch(key, { meshId, folderId }, [{ kind: "cutoff", replicaId: key.replicaId, epoch, counter, subject: target.replicaId, subjectEpoch: target.actor.epoch, limit }]);
};

test("adversarial: a revoked device cannot widen its own window, under its own key or a new epoch", () => {
  const [g, a, b] = folder(3);
  a!.write("before.txt", file("before", 1));
  meshAll([g!, a!, b!]);
  g!.revoke(a!.principal);
  meshAll([g!, a!, b!]);
  // a signs a cutoff for itself with a huge limit, then writes in the same epoch and in a new one
  const self = rawCutoff(a!, a!, 1_000_000);
  for (const r of [g!, b!]) r.receive(self);
  const later = signBatch(a!.identity.key, { meshId, folderId }, [{ kind: "put", replicaId: a!.replicaId, epoch: a!.actor.epoch, counter: a!.identity.counter + 1, path: "after.txt", type: "file", size: 1, mtime: 2, sha256: sha("x"), chunks: [{ len: 1, sha: sha("x") }], vector: [{ replicaId: a!.replicaId, epoch: a!.actor.epoch, counter: a!.identity.counter + 1 }] }]);
  for (const r of [g!, b!]) r.receive(later);
  const fresh = new Replica({ meshId, folderId, owner: hex(g!.replicaId), key: a!.identity.key });
  fresh.receiveRecords(g!.records());
  assert.throws(() => fresh.write("new-epoch.txt", file("n", 3)), (x) => x instanceof SyncError && x.code === "not_allowed");
  for (const r of [g!, b!]) {
    assert.ok(r.view().has("before.txt"));
    assert.ok(!r.view().has("after.txt"), "past the window: refused");
  }
});

test("adversarial: a cutoff signed by someone who is not a writer counts for nothing", () => {
  const [g, a] = folder(2);
  a!.write("x.txt", file("x", 1));
  meshAll([g!, a!]);
  g!.revoke(a!.principal);
  meshAll([g!, a!]);
  const outsider = new Replica({ meshId, folderId, owner: hex(g!.replicaId), key: replicaKey(seed(77)) });
  outsider.receiveRecords(g!.records());
  g!.receive(rawCutoff(outsider, a!, 1_000_000));
  for (const v of g!.state().policy.cutoffs.values()) assert.ok(v < 1_000_000);
});

test("adversarial (the documented edge): a writer still trusted can vouch for a revoked device's records", () => {
  const [g, a, w] = folder(3);
  meshAll([g!, a!, w!]);
  g!.revoke(a!.principal);
  meshAll([g!, a!, w!]);
  // w - still a writer - publishes a huge cutoff for a: its later records count. This is the guarantee's edge: a
  // trusted writer could as well write the same content itself, so revocation cannot protect against it.
  g!.receive(rawCutoff(w!, a!, 1_000_000));
  assert.ok([...g!.state().policy.cutoffs.values()].some((v) => v === 1_000_000));
});

test("resources: a batch over 64 MiB is refused before decoding; records far past a gap are not kept", () => {
  const [g, a] = folder(2);
  const big = signBatch(g!.identity.key, { meshId, folderId }, [{ kind: "close", replicaId: g!.replicaId, epoch: g!.actor.epoch, counter: g!.identity.counter, subjectEpoch: new Uint8Array(16) }]);
  const fake = { ...big, records: [new Uint8Array(MAX_BATCH_BYTES + 1)] };
  assert.throws(() => a!.receive(fake), (x) => (x as { code?: string }).code === "too_long" || (x as { code?: string }).code === "bad_batch");
  // a record MAX_AHEAD+1 past the held prefix of its actor
  const k = replicaKey(seed(55));
  const ep = new Uint8Array(16).fill(55);
  const far = signBatch(k, { meshId, folderId }, [{ kind: "close", replicaId: k.replicaId, epoch: ep, counter: MAX_AHEAD + 2, subjectEpoch: new Uint8Array(16) }]);
  assert.equal(a!.receive(far), 0);
});
