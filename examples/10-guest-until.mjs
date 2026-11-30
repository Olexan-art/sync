// A guest who may read a folder for a while: invited with `until`, it gets what is there; once the time is up it is
// served nothing new (each side checks by its own clock) and keeps what it already copied.
// Run it: node examples/10-guest-until.mjs
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { accept, onOffer, syncFolder } from "@hromada/sync";

const tmp = (n) => mkdtempSync(join(tmpdir(), n));
const until = async (ok) => { for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50)); };

const ownerMesh = await createMesh({ dir: tmp("mesh-owner-"), name: "owner" });
const guestMesh = await joinMesh(ownerMesh.createInvite(), { dir: tmp("mesh-guest-"), name: "guest" });
await until(() => !!ownerMesh.member("guest"));

const guestDir = tmp("guest-");
let guest;
onOffer(guestMesh, async (offer) => {
  console.log(`guest: offered mode ${offer.mode}, for ${Math.round((offer.until - Date.now()) / 1000)} s`);
  guest = await accept(guestMesh, offer, { path: guestDir, pollMs: 200 });
});

const dir = tmp("owner-");
writeFileSync(join(dir, "slides.pdf"), "the slides");
const end = Date.now() + 3000;
const owner = await syncFolder(ownerMesh, { path: dir, with: { guest: { mode: "receive", until: end } }, pollMs: 200 });
await owner.syncNow();
await until(() => existsSync(join(guestDir, "slides.pdf")));
console.log(`guest has slides.pdf: ${readFileSync(join(guestDir, "slides.pdf"), "utf8")}`);

await until(() => Date.now() > end + 300);
writeFileSync(join(dir, "notes.txt"), "after the meeting");
await owner.syncNow();
await guest.syncNow();
await new Promise((r) => setTimeout(r, 1000));
await guest.syncNow();
console.log(`after until - guest has notes.txt: ${existsSync(join(guestDir, "notes.txt"))}, still has slides.pdf: ${existsSync(join(guestDir, "slides.pdf"))}`);

await owner.close();
await guest.close();
await ownerMesh.stop();
await guestMesh.stop();
