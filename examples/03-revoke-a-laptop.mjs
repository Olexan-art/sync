// A laptop is lost: the owner takes its rights away. What it wrote before stays; what it writes after is refused everywhere.
// Run it: node examples/03-revoke-a-laptop.mjs
import { createHash, randomBytes } from "node:crypto";
import { RIGHTS, Replica, replicaKey } from "@hromada/sync";

const meshId = new TextEncoder().encode("my-mesh"), folderId = randomBytes(16);
const keys = [replicaKey(), replicaKey(), replicaKey()];
const owner = Buffer.from(keys[0].replicaId).toString("hex");
const [pc, laptop, nas] = keys.map((key) => new Replica({ meshId, folderId, owner, key }));
const send = (from, ...to) => { from.flush(); for (const t of to) t.receiveRecords(from.records()); };
const file = (text, mtime) => { const sha256 = createHash("sha256").update(text).digest(); return { type: "file", size: text.length, mtime, sha256, chunks: [{ len: text.length, sha: sha256 }] }; };

pc.grant(laptop.principal, RIGHTS.write);
pc.grant(nas.principal, RIGHTS.write);
send(pc, laptop, nas);

laptop.write("report.txt", file("written before it was lost", 1));
send(laptop, pc, nas);

pc.revoke(laptop.principal); // the owner's decision: a signed record, not a clock
send(pc, laptop, nas);
console.log(`laptop may write now: ${laptop.canWrite()}`);

const thief = new Replica({ meshId, folderId, owner, key: keys[1] }); // someone with the stolen key, a new run
send(pc, thief);
try { thief.write("evil.txt", file("written after", 2)); } catch (e) { console.log(`write refused: ${e.code}`); }
for (const r of [pc, nas]) console.log(`${r === pc ? "pc " : "nas"}: ${[...r.view().keys()].sort().join(", ")}`);
