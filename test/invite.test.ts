// Stage 0.5: invitations (pvm-sync-offer), `with`, and syncFolder() over real hromada meshes in one process.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { accept, linkFolder, onOffer, syncFolder, type Offer, type SyncLink } from "../src/net/transport.js";

const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-inv-"));
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);

async function meshes(names: string[]) {
  const root = await tmp();
  const ms: Mesh[] = [await createMesh({ dir: join(root, "mesh-" + names[0]), name: names[0]! })];
  for (const n of names.slice(1)) ms.push(await joinMesh(ms[0]!.createInvite(), { dir: join(root, "mesh-" + n), name: n }));
  for (const n of names.slice(1)) await until(`${n} meets ${names[0]}`, () => !!ms[0]!.member(n));
  const links: SyncLink[] = [];
  const done = async () => {
    for (const l of links.splice(0)) await l.close().catch(() => {});
    for (const m of ms) await m.stop();
  };
  return { ms, links, done };
}

test("0.5 invite: `with` offers the folder, the NAS accepts, gets the files in receive mode and only reading", async (t) => {
  const w = await meshes(["laptop", "nas"]);
  t.after(w.done);
  const [laptop, nas] = w.ms;
  const offers: Offer[] = [];
  onOffer(nas!, (o) => offers.push(o));
  const dl = await tmp();
  await fsp.writeFile(join(dl, "report.txt"), "from the laptop");
  const owner = await syncFolder(laptop!, { path: dl, with: { nas: "receive" }, label: "Documents", pollMs: 100 });
  w.links.push(owner);
  await owner.syncNow();
  await until("the offer reaches the NAS", () => offers.length > 0);
  const o = offers[0]!;
  assert.equal(o.folder, owner.folderHex);
  assert.equal(o.mode, "receive");
  assert.equal(o.rights, RIGHTS.read, "receive is offered reading only");
  assert.equal(o.fromName, "laptop");
  assert.equal(o.label, "Documents");
  const dn = await tmp();
  const replica = await accept(nas!, o, { path: dn, pollMs: 100 });
  w.links.push(replica);
  await until("report.txt on the NAS", async () => (await read(dn, "report.txt")) === "from the laptop");
  assert.equal(replica.folder.mode, "receive");
  assert.ok(owner.folder.replica.mayRead(replica.folder.replica.principal), "the accepted replica may read");
  assert.ok(!replica.folder.replica.canWrite(), "and may not write");
  // a local file on the NAS stays there
  await fsp.writeFile(join(dn, "nas-only.txt"), "local");
  await replica.syncNow();
  await owner.syncNow();
  assert.ok(!existsSync(join(dl, "nas-only.txt")));
});

test("0.5 invite: no consent, nothing happens; a device not invited gets no rights by joining with the folder id", async (t) => {
  const w = await meshes(["laptop", "pc", "stranger"]);
  t.after(w.done);
  const [laptop, pc, stranger] = w.ms;
  const dl = await tmp();
  await fsp.writeFile(join(dl, "secret.txt"), "for the pc only");
  const owner = await syncFolder(laptop!, { path: dl, pollMs: 100 });
  w.links.push(owner);
  // the pc runs sync (another folder of its own) but listens to no offers: the offer is refused
  w.links.push(await syncFolder(pc!, { path: await tmp(), pollMs: 100 }));
  await assert.rejects(owner.share(pc!.dev), (e: { code?: string }) => e.code === "offer_refused");
  // the stranger knows the folder id and owner (from elsewhere) and starts a replica: no offer was made to it
  const ds = await tmp();
  const f = await SyncFolder.join(ds, { meshId: new TextEncoder().encode(laptop!.id), folderId: owner.folder.replica.folder.folderId, owner: owner.folder.replica.folder.owner });
  const sl = linkFolder(f, stranger!, { pollMs: 100 });
  w.links.push(sl);
  await owner.syncNow();
  await sl.syncNow();
  await new Promise((r) => setTimeout(r, 1500));
  await sl.syncNow();
  assert.ok(!existsSync(join(ds, "secret.txt")), "nothing reaches a replica nobody invited");
  assert.ok(!owner.folder.replica.mayRead(f.replica.principal));
  // an offer made to the pc does not admit the stranger's replica either, even one that says hello after it
  onOffer(pc!, () => {});
  await owner.share(pc!.dev);
  await sl.close();
  w.links.splice(w.links.indexOf(sl), 1);
  const ds2 = await tmp();
  const f2 = await SyncFolder.join(ds2, { meshId: new TextEncoder().encode(laptop!.id), folderId: owner.folder.replica.folder.folderId, owner: owner.folder.replica.folder.owner });
  const sl2 = linkFolder(f2, stranger!, { pollMs: 100 });
  w.links.push(sl2);
  await until("the new replica says hello", () => sl2.peers().length > 0);
  await sl2.syncNow();
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!owner.folder.replica.mayRead(f2.replica.principal), "an offer is bound to the device it was made to");
  assert.ok(!existsSync(join(ds2, "secret.txt")));
});

test("0.5 invite: a guest with `until` reads until then, and is refused after", async (t) => {
  const w = await meshes(["laptop", "guest"]);
  t.after(w.done);
  const [laptop, guest] = w.ms;
  const offers: Offer[] = [];
  onOffer(guest!, (o) => offers.push(o));
  const dl = await tmp();
  await fsp.writeFile(join(dl, "a.txt"), "before");
  const owner = await syncFolder(laptop!, { path: dl, pollMs: 100 });
  w.links.push(owner);
  await owner.syncNow();
  const end = Date.now() + 4000;
  await owner.share(guest!.dev, { mode: "receive", until: end });
  await until("the offer", () => offers.length > 0);
  assert.equal(offers[0]!.until, end);
  const dg = await tmp();
  const g = await accept(guest!, offers[0]!, { path: dg, pollMs: 100 });
  w.links.push(g);
  await until("a.txt at the guest", async () => (await read(dg, "a.txt")) === "before");
  await until("the time is up", () => Date.now() > end + 200, 10_000);
  await fsp.writeFile(join(dl, "b.txt"), "after");
  await owner.syncNow();
  await g.syncNow();
  await new Promise((r) => setTimeout(r, 1000));
  await g.syncNow();
  assert.ok(!existsSync(join(dg, "b.txt")), "nothing new after until");
  assert.equal(await read(dg, "a.txt"), "before", "the guest keeps what it copied");
});

test("0.5 with: a replica serves only the members named there (and owners)", async (t) => {
  const w = await meshes(["laptop", "pc", "tablet"]);
  t.after(w.done);
  const [laptop, pc, tablet] = w.ms;
  const meshId = new TextEncoder().encode(laptop!.id);
  const [da, dp, dt] = [await tmp(), await tmp(), await tmp()];
  const a = await SyncFolder.create(da, { meshId });
  const p = await SyncFolder.join(dp, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  const tb = await SyncFolder.join(dt, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  // both may read by the ACL, but the laptop works only with the pc
  await a.grant(p.replica.principal, RIGHTS.read | RIGHTS.write);
  await a.grant(tb.replica.principal, RIGHTS.read);
  await fsp.writeFile(join(da, "x.txt"), "x");
  const la = linkFolder(a, laptop!, { pollMs: 100, with: { pc: "both" } });
  const lp = linkFolder(p, pc!, { pollMs: 100 });
  const lt = linkFolder(tb, tablet!, { pollMs: 100, with: { laptop: "both" } });
  w.links.push(la, lp, lt);
  await la.syncNow();
  await until("x.txt on the pc", async () => (await read(dp, "x.txt")) === "x");
  await lt.syncNow();
  await new Promise((r) => setTimeout(r, 1000));
  await lt.syncNow();
  assert.equal(la.allowed(tablet!.dev), false, "the laptop does not serve the tablet");
  // the pc has no `with`: it serves everyone the folder allows, so the tablet gets the file through it
  await until("x.txt on the tablet through the pc", async () => {
    await lt.syncNow();
    return (await read(dt, "x.txt")) === "x";
  });
});

test("0.5 syncFolder: with an id it only opens - a missing marker or another folder is an error", async (t) => {
  const w = await meshes(["laptop"]);
  t.after(w.done);
  const [laptop] = w.ms;
  const d = await tmp();
  await assert.rejects(syncFolder(laptop!, { path: d, id: "00".repeat(16) }), (e: { code?: string }) => e.code === "no_marker");
  assert.ok(!existsSync(join(d, ".hromada")), "nothing was created");
  const l = await syncFolder(laptop!, { path: d });
  const id = l.folderHex;
  await l.close();
  await assert.rejects(syncFolder(laptop!, { path: d, id: "11".repeat(16) }), (e: { code?: string }) => e.code === "wrong_folder");
  const again = await syncFolder(laptop!, { path: d, id });
  assert.equal(again.folderHex, id, "the same folder opens again");
  w.links.push(again);
});
