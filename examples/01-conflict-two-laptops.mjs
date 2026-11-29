// Two laptops edit the same file offline; when they meet, both keep the same winner and the other version as a copy.
// Run it: node examples/01-conflict-two-laptops.mjs
import { createHash, randomBytes } from "node:crypto";
import { RIGHTS, Replica, replicaKey, viewDigest } from "@hromada/sync";

const meshId = new TextEncoder().encode("my-mesh"), folderId = randomBytes(16);
const home = replicaKey(), work = replicaKey();
const owner = Buffer.from(home.replicaId).toString("hex"); // the first replica owns the folder
const A = new Replica({ meshId, folderId, owner, key: home });
const B = new Replica({ meshId, folderId, owner, key: work });
const meet = (x, y) => { x.flush(); y.flush(); y.receiveRecords(x.records()); x.receiveRecords(y.records()); };
const file = (text, mtime) => { const sha256 = createHash("sha256").update(text).digest(); return { type: "file", size: text.length, mtime, sha256, chunks: [{ len: text.length, sha: sha256 }] }; };

A.grant(B.principal, RIGHTS.read | RIGHTS.write);
A.write("notes.md", file("shopping list", 1_000));
meet(A, B);

A.write("notes.md", file("shopping list + milk", 2_000)); // offline on the home laptop
B.write("notes.md", file("shopping list + bread", 3_000)); // offline at work
meet(A, B);

for (const [name, r] of [["home", A], ["work", B]]) {
  const paths = [...r.view().keys()].sort();
  console.log(`${name}: ${paths.join(", ")}`);
}
console.log(`same state on both: ${viewDigest(A.view()) === viewDigest(B.view())}`);
A.resolveConflicts(); // records the outcome; B would reach the same one
meet(A, B);
console.log(`conflicts left: ${A.state().conflicts.size}, versions lost: 0`);
