// 0.6: the state updated in place (addData) against computing it whole, in the cases the fuzz rarely makes.
// Replica.hold throws when the two differ while SYNC_CHECK_STATE=1.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { hex } from "../src/enc.js";
import { replicaKey } from "../src/batch.js";
import { RIGHTS } from "../src/record.js";
import { Replica } from "../src/replica.js";
import { viewDigest } from "../src/state.js";

process.env.SYNC_CHECK_STATE = "1";
const meshId = new TextEncoder().encode("incremental");
const folderId = new Uint8Array(16).fill(0x61);
const seed = (n: number) => new Uint8Array(32).fill(n);
const sha = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());
const file = (text: string, mtime: number) => ({ type: "file" as const, size: text.length, mtime, sha256: sha(text), chunks: [{ len: text.length, sha: sha(text) }] });
const replicas = (n: number) => {
  const keys = Array.from({ length: n }, (_, i) => replicaKey(seed(i + 11)));
  const owner = hex(keys[0]!.replicaId);
  return keys.map((key, i) => new Replica({ meshId, folderId, owner, key, epoch: new Uint8Array(16).fill(i + 1) }));
};
/** One record at a time, the state read between: every arrival goes through the in-place path when it can. */
const oneByOne = (to: Replica, list: ReturnType<Replica["records"]>) => {
  for (const r of list) {
    to.receiveRecords([r]);
    to.state();
  }
};

test("0.6 incremental: a put from someone the replica knows no grant for is not taken", () => {
  const [o, b, c] = replicas(3);
  o!.grant(b!.principal, RIGHTS.read | RIGHTS.write);
  o!.flush();
  b!.receiveRecords(o!.records());
  b!.write("from-b.md", file("b", 1));
  b!.flush();
  c!.state();
  const before = Replica.counts.full;
  // only b's own record reaches c, without the grant
  oneByOne(c!, b!.records().filter((r) => !o!.records().some((x) => hex(x.bytes) === hex(r.bytes))));
  assert.ok(!c!.view().has("from-b.md"), "no grant here: not in the view");
  assert.ok(Replica.counts.full > before, "it went the whole way");
  // the grant arrives: now it counts
  oneByOne(c!, o!.records());
  assert.ok(c!.view().has("from-b.md"));
});

test("0.6 incremental: a conflict, its resolution and copies, delivered in 300 orders one record at a time", () => {
  const [o, a, b] = replicas(3);
  for (const r of [a!, b!]) o!.grant(r.principal, RIGHTS.read | RIGHTS.write);
  o!.flush();
  for (const r of [a!, b!]) r.receiveRecords(o!.records());
  a!.write("plan.md", file("from a", 5));
  b!.write("plan.md", file("from b", 6));
  a!.write("a-only.md", file("a", 7));
  for (const r of [a!, b!]) {
    r.flush();
    o!.receiveRecords(r.records());
  }
  o!.resolveConflicts();
  o!.write("plan.md", file("from o after", 9));
  o!.flush();
  const all = o!.records();
  const want = viewDigest(o!.view());
  let s = 77;
  const rnd = (n: number) => {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s % n;
  };
  const fast = Replica.counts.fast;
  for (let i = 0; i < 300; i++) {
    const list = [...all];
    for (let j = list.length - 1; j > 0; j--) {
      const k = rnd(j + 1);
      [list[j], list[k]] = [list[k]!, list[j]!];
    }
    const d = replicas(4)[3]!;
    d.state();
    oneByOne(d, list);
    assert.equal(viewDigest(d.view()), want, `order ${i}`);
  }
  assert.ok(Replica.counts.fast > fast, "the in-place path ran");
});
