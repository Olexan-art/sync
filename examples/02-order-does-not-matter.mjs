// Three machines change one file at once; whatever order their changes arrive in, everyone ends with the same folder.
// Run it: node examples/02-order-does-not-matter.mjs
import { createHash, randomBytes } from "node:crypto";
import { RIGHTS, Replica, replicaKey, viewDigest } from "@hromada/sync";

const meshId = new TextEncoder().encode("my-mesh"), folderId = randomBytes(16);
const keys = [replicaKey(), replicaKey(), replicaKey()];
const owner = Buffer.from(keys[0].replicaId).toString("hex");
const [a, b, c] = keys.map((key) => new Replica({ meshId, folderId, owner, key }));
const file = (text, mtime) => { const sha256 = createHash("sha256").update(text).digest(); return { type: "file", size: text.length, mtime, sha256, chunks: [{ len: text.length, sha: sha256 }] }; };

a.grant(b.principal, RIGHTS.write);
a.grant(c.principal, RIGHTS.write);
a.flush();
for (const r of [b, c]) r.receiveRecords(a.records());

a.write("plan.txt", file("plan from a", 100));
b.write("plan.txt", file("plan from b", 300));
c.write("plan.txt", file("plan from c", 200));
const sent = [a, b, c].map((r) => (r.flush(), r.records()));

const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const results = new Set();
for (const order of orders) {
  const fresh = new Replica({ meshId, folderId, owner, key: replicaKey() });
  for (const i of order) fresh.receiveRecords(sent[i]);
  results.add(viewDigest(fresh.view()));
}
console.log(`${orders.length} arrival orders, ${results.size} resulting folder state`);
for (const r of [b, c]) a.receiveRecords(r.records());
console.log(`winner: plan.txt, copies: ${[...a.view().keys()].filter((p) => p.includes("sync-conflict")).length}`);
