// A NAS that keeps a copy of the laptop's folder: invited by the laptop, it accepts, takes every change in `receive`
// mode, keeps its own files to itself, and a delete on the laptop lands in the NAS trash.
// Run it: node examples/08-nas-receive.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { accept, onOffer, syncFolder } from "@hromada/sync";

const tmp = (n) => mkdtempSync(join(tmpdir(), n));
const until = async (ok) => { for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50)); };

const laptopMesh = await createMesh({ dir: tmp("mesh-laptop-"), name: "laptop" });
const nasMesh = await joinMesh(laptopMesh.createInvite(), { dir: tmp("mesh-nas-"), name: "nas" });
await until(() => !!laptopMesh.member("nas"));

// the NAS says which invitations it takes: here, any from the laptop
const nasDir = tmp("nas-");
let nas;
onOffer(nasMesh, async (offer) => {
  console.log(`nas: offered "${offer.label}" by ${offer.fromName}, mode ${offer.mode}`);
  if (offer.fromName === "laptop") nas = await accept(nasMesh, offer, { path: nasDir, pollMs: 200 });
});

// the laptop shares its folder with the NAS, in one line
const laptopDir = tmp("laptop-");
writeFileSync(join(laptopDir, "report.txt"), "Q3 report");
const laptop = await syncFolder(laptopMesh, { path: laptopDir, with: { nas: "receive" }, label: "Documents", pollMs: 200 });
await laptop.syncNow();
await until(() => existsSync(join(nasDir, "report.txt")));
console.log(`nas has report.txt: ${readFileSync(join(nasDir, "report.txt"), "utf8")}`);
console.log(`nas may write: ${nas.folder.replica.canWrite()}`);

writeFileSync(join(nasDir, "nas-notes.txt"), "kept on the NAS only");
await nas.syncNow();
rmSync(join(laptopDir, "report.txt"));
await laptop.syncNow();
await until(() => nas.folder.trashed().some((t) => t.path === "report.txt")); // gone from the folder, kept in the trash
console.log(`laptop sees nas-notes.txt: ${existsSync(join(laptopDir, "nas-notes.txt"))}`);
console.log(`nas trash: ${nas.folder.trashed().map((t) => t.path).join(", ")}`);

await laptop.close();
await nas.close();
await laptopMesh.stop();
await nasMesh.stop();
