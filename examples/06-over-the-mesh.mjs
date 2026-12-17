// Two replicas of one folder on two hromada mesh members: the files travel over the mesh's encrypted connections.
// Here both members run in one process for the demo; on two machines each runs its half.
// Run it: node examples/06-over-the-mesh.mjs
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { RIGHTS, SyncFolder, linkFolder } from "@hromada/sync";

const tmp = (n) => mkdtempSync(join(tmpdir(), n));
// a replaced file is moved to the trash before the new one takes its place: for a moment it is not there
const text = (f) => { try { return readFileSync(f, "utf8"); } catch { return ""; } };
const until = async (ok) => { for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50)); };

// the mesh: a laptop creates it, the pc joins with an invite
const laptopMesh = await createMesh({ dir: tmp("mesh-laptop-"), name: "laptop" });
const pcMesh = await joinMesh(laptopMesh.createInvite(), { dir: tmp("mesh-pc-"), name: "pc" });
await until(() => !!laptopMesh.member("pc"));

// the folder: created on the laptop, joined on the pc, the pc allowed to write
const meshId = new TextEncoder().encode(laptopMesh.id);
const laptop = tmp("laptop-"), pc = tmp("pc-");
const a = await SyncFolder.create(laptop, { meshId });
const b = await SyncFolder.join(pc, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
const la = linkFolder(a, laptopMesh, { every: 500 }), lb = linkFolder(b, pcMesh, { every: 500 });

writeFileSync(join(laptop, "notes.md"), "written on the laptop");
await la.syncNow();
await until(() => readdirSync(pc).includes("notes.md"));
console.log(`pc has notes.md: ${readFileSync(join(pc, "notes.md"), "utf8")}`);

writeFileSync(join(pc, "notes.md"), "edited on the pc");
await lb.syncNow();
await until(() => text(join(laptop, "notes.md")) === "edited on the pc");
console.log(`laptop sees the edit: ${readFileSync(join(laptop, "notes.md"), "utf8")}`);
console.log(`peers of the laptop: ${la.peers().length}`);

la.stop();
lb.stop();
await a.close();
await b.close();
await laptopMesh.stop();
await pcMesh.stop();
for (const d of [laptop, pc]) rmSync(d, { recursive: true, force: true });
