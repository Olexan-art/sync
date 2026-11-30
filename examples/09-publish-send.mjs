// Publishing a site to two servers: the publisher's folder is in `send` mode (its changes go out, nothing comes back),
// the servers in `receive` (they take the published version; a hotfix made on a server stays there, and when the next
// version comes it steps aside as a local copy instead of being lost).
// Run it: node examples/09-publish-send.mjs
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { accept, onOffer, syncFolder } from "@hromada/sync";

const tmp = (n) => mkdtempSync(join(tmpdir(), n));
const until = async (ok) => { for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 50)); };
const read = (d, p) => { try { return readFileSync(join(d, p), "utf8"); } catch { return undefined; } };

const pubMesh = await createMesh({ dir: tmp("mesh-pub-"), name: "publisher" });
const servers = [];
for (const name of ["web1", "web2"]) {
  const mesh = await joinMesh(pubMesh.createInvite(), { dir: tmp(`mesh-${name}-`), name });
  const dir = tmp(`${name}-`);
  const s = { name, mesh, dir };
  onOffer(mesh, async (offer) => { s.link = await accept(mesh, offer, { path: dir, pollMs: 200 }); });
  servers.push(s);
}
await until(() => pubMesh.members().length === 2);

const site = tmp("site-");
writeFileSync(join(site, "index.html"), "<h1>v1</h1>");
const pub = await syncFolder(pubMesh, { path: site, mode: "send", with: { web1: "receive", web2: "receive" }, pollMs: 200 });
await pub.syncNow();
await until(() => servers.every((s) => read(s.dir, "index.html") === "<h1>v1</h1>"));
console.log(`published v1 to: ${servers.map((s) => s.name).join(", ")}`);

// a hotfix by hand on web1, then the next version from the publisher
writeFileSync(join(servers[0].dir, "index.html"), "<h1>v1 hotfix</h1>");
await servers[0].link.syncNow();
writeFileSync(join(site, "index.html"), "<h1>v2</h1>");
await pub.syncNow();
await until(() => servers.every((s) => read(s.dir, "index.html") === "<h1>v2</h1>"));
for (const s of servers) await s.link.syncNow();
console.log(`both serve v2: ${servers.every((s) => read(s.dir, "index.html") === "<h1>v2</h1>")}`);
const copy = readdirSync(servers[0].dir).find((n) => n.startsWith("index.local-"));
console.log(`web1 kept its hotfix as ${copy?.replace(/\d{8}-\d{6}/, "<time>")}: ${read(servers[0].dir, copy)}`);
console.log(`publisher still has: ${read(site, "index.html")}`);

await pub.close();
for (const s of servers) await s.link.close();
await pubMesh.stop();
for (const s of servers) await s.mesh.stop();
