// Two real folders kept in step on one machine: files, a folder, an edit on both sides, a delete into the trash.
// Run it: node examples/05-two-real-folders.mjs
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS, SyncFolder } from "@hromada/sync";

const meshId = new TextEncoder().encode("my-mesh");
const laptop = mkdtempSync(join(tmpdir(), "laptop-")), pc = mkdtempSync(join(tmpdir(), "pc-"));
const folders = [];
const fetch = async (sha) => { for (const f of folders) { const b = await f.localChunk(sha); if (b) return b; } };
const a = await SyncFolder.create(laptop, { meshId, fetch });
const b = await SyncFolder.join(pc, { meshId, fetch, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
folders.push(a, b);
a.replica.grant(b.replica.principal, RIGHTS.write);
const meet = async () => { for (const [x, y] of [[a, b], [b, a]]) { await x.persist(); await y.receive(x.replica.records(), x.replica.stubs()); } };
const round = async () => { await a.sync(); await b.sync(); await meet(); await a.sync(); await b.sync(); };
const list = (dir) => readdirSync(dir, { recursive: true }).filter((p) => !String(p).startsWith(".hromada")).map((p) => String(p).split("\\").join("/")).sort();

mkdirSync(join(laptop, "photos"));
writeFileSync(join(laptop, "notes.md"), "shopping list");
writeFileSync(join(laptop, "photos", "cat.jpg"), Buffer.alloc(300_000, 9));
await round();
console.log(`pc has: ${list(pc).join(", ")}`);

writeFileSync(join(laptop, "notes.md"), "shopping list + milk"); // both edit before they meet
writeFileSync(join(pc, "notes.md"), "shopping list + bread");
await round();
await round();
console.log(`after an edit on both: ${list(pc).filter((p) => p.startsWith("notes")).length} versions of notes.md on each side`);

rmSync(join(pc, "photos", "cat.jpg"));
await round();
console.log(`cat.jpg on the laptop: ${list(laptop).includes("photos/cat.jpg") ? "still there" : "moved to its trash"} (${a.trashed().length} in the trash)`);
console.log(`same files on both: ${JSON.stringify(list(laptop)) === JSON.stringify(list(pc))}`);
await a.close();
await b.close();
for (const d of [laptop, pc]) rmSync(d, { recursive: true, force: true });
