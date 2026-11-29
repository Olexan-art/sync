// A machine is restored from last week's backup and edits a file before it meets anyone. The edit it no longer
// remembers, which another machine already has, is not overwritten: both versions stay.
// Run it: node examples/04-restore-from-backup.mjs
import { createHash, randomBytes } from "node:crypto";
import { RIGHTS, Replica, replicaKey } from "@hromada/sync";

const meshId = new TextEncoder().encode("my-mesh"), folderId = randomBytes(16);
const pcKey = replicaKey(), laptopKey = replicaKey();
const owner = Buffer.from(pcKey.replicaId).toString("hex");
const pc = new Replica({ meshId, folderId, owner, key: pcKey });
let laptop = new Replica({ meshId, folderId, owner, key: laptopKey });
const send = (from, to) => { from.flush(); to.receiveRecords(from.records()); to.receiveStubs(from.stubs()); };
const file = (text, mtime) => { const sha256 = createHash("sha256").update(text).digest(); return { type: "file", size: text.length, mtime, sha256, chunks: [{ len: text.length, sha: sha256 }] }; };
const text = (r, p) => (r.view().get(p) ? Buffer.from(r.view().get(p).sha256).toString("hex").slice(0, 8) : "-");

pc.grant(laptop.principal, RIGHTS.write);
send(pc, laptop);
laptop.write("thesis.md", file("chapter 1", 1));
send(laptop, pc);
laptop.flush();
const backup = { records: laptop.records(), stubs: laptop.stubs() }; // last week

laptop.write("thesis.md", file("chapter 1 + chapter 2", 2)); // reached the pc...
send(laptop, pc);

laptop = new Replica({ meshId, folderId, owner, key: laptopKey }); // ...then the disk died; restored from the backup
laptop.receiveRecords(backup.records);
laptop.receiveStubs(backup.stubs);
laptop.write("thesis.md", file("chapter 1 + a new chapter 2", 3)); // offline, before meeting anyone

send(laptop, pc);
send(pc, laptop);
pc.resolveConflicts();
send(pc, laptop);
const kept = [...pc.view().keys()].filter((p) => p.startsWith("thesis"));
console.log(`versions kept: ${kept.length} (${kept.join(", ")})`);
console.log(`pc and laptop agree: ${text(pc, "thesis.md") === text(laptop, "thesis.md")}`);
