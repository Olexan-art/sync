// Stage 0.4: replicas over a real hromada mesh, in one process - encrypted connections between member devices, the four
// pvm-sync-* calls on top.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { sign as edSign } from "node:crypto";
import { join } from "node:path";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { linkFolder, type SyncLink } from "../src/net/transport.js";

const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-net-"));
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);

async function world(names: string[]) {
  const root = await tmp();
  const meshes: Mesh[] = [await createMesh({ dir: join(root, "mesh-" + names[0]), name: names[0]! })];
  for (const n of names.slice(1)) meshes.push(await joinMesh(meshes[0]!.createInvite(), { dir: join(root, "mesh-" + n), name: n }));
  for (const n of names.slice(1)) await until(`${n} meets ${names[0]}`, () => !!meshes[0]!.member(n));
  const meshId = new TextEncoder().encode(meshes[0]!.id);
  const dirs = await Promise.all(names.map(() => tmp()));
  const folders: SyncFolder[] = [await SyncFolder.create(dirs[0]!, { meshId })];
  for (const d of dirs.slice(1)) folders.push(await SyncFolder.join(d, { meshId, folderId: folders[0]!.replica.folder.folderId, owner: folders[0]!.replica.folder.owner }));
  const links: SyncLink[] = [];
  let closed = false;
  const done = async () => {
    if (closed) return;
    closed = true;
    for (const l of links) l.stop();
    for (const f of folders) await f.close();
    for (const m of meshes) await m.stop();
  };
  return { meshes, folders, dirs, links, done };
}

test("net: files reach the other replica over the mesh; edits on both keep both", async (t) => {
  const w = await world(["laptop", "pc"]);
  t.after(w.done);
  const [a, b] = w.folders;
  const [da, db] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  await a!.persist();
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 100 }), linkFolder(b!, w.meshes[1]!, { pollMs: 100 }));
  await fsp.writeFile(join(da!, "notes.md"), "hello over the mesh");
  await fsp.mkdir(join(da!, "photos"));
  await fsp.writeFile(join(da!, "photos", "big.bin"), Buffer.alloc(900_000, 3)); // several chunks
  await w.links[0]!.syncNow();
  await until("notes.md on the pc", async () => (await read(db!, "notes.md")) === "hello over the mesh");
  await until("big.bin on the pc", async () => (await fsp.stat(join(db!, "photos", "big.bin")).then((s) => s.size, () => 0)) === 900_000);
  // both edit before they meet again
  await fsp.writeFile(join(da!, "notes.md"), "from the laptop");
  await fsp.writeFile(join(db!, "notes.md"), "from the pc");
  await a!.sync();
  await b!.sync();
  for (let i = 0; i < 3; i++) {
    await w.links[0]!.syncNow();
    await w.links[1]!.syncNow();
  }
  for (const d of [da!, db!]) {
    const names = (await fsp.readdir(d)).filter((n) => n.startsWith("notes"));
    const texts = await Promise.all(names.map((n) => read(d, n)));
    assert.ok(texts.includes("from the laptop") && texts.includes("from the pc"), `${d}: ${names.join(", ")}`);
  }
});

test("net: a mesh member without a grant to the folder gets nothing, and what it writes counts nowhere", async (t) => {
  const w = await world(["owner", "friend", "stranger"]);
  t.after(w.done);
  const [a, b, c] = w.folders;
  const [da, db, dc] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  await a!.persist();
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 100 }), linkFolder(b!, w.meshes[1]!, { pollMs: 100 }), linkFolder(c!, w.meshes[2]!, { pollMs: 100 }));
  await fsp.writeFile(join(da!, "private.txt"), "for friends");
  await w.links[0]!.syncNow();
  await until("the friend has it", async () => (await read(db!, "private.txt")) === "for friends");
  await w.links[2]!.syncNow();
  await new Promise((r) => setTimeout(r, 500));
  await w.links[2]!.syncNow();
  assert.ok(!existsSync(join(dc!, "private.txt")), "the stranger got nothing");
});

test("net: a replica that joins later catches up from whoever is there", async (t) => {
  const w = await world(["a", "b"]);
  t.after(w.done);
  const [a, b] = w.folders;
  const [da, db] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  for (let i = 0; i < 20; i++) await fsp.writeFile(join(da!, `f${i}.txt`), `file ${i}`);
  await a!.sync();
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 100 }));
  await new Promise((r) => setTimeout(r, 300));
  // no syncNow: the link pulls from the member it meets and applies on its own
  w.links.push(linkFolder(b!, w.meshes[1]!, { pollMs: 100, every: 200 }));
  await until("b caught up", async () => (await fsp.readdir(db!)).filter((n) => n.startsWith("f")).length === 20);
});

const helloMsg = (meshId: string, folderHex: string, replica: string, dev: string) =>
  Buffer.concat([Buffer.from("hromada-sync/1 hello\0"), Buffer.from(meshId), Buffer.from([0]), Buffer.from(folderHex, "hex"), Buffer.from(replica, "hex"), Buffer.from(dev)]);

test("net: a member cannot pass for another replica - neither a forged hello nor one replayed from another device", async (t) => {
  const w = await world(["owner", "friend", "stranger"]);
  t.after(w.done);
  const [a, b, c] = w.folders;
  const [da] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  await a!.persist();
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 100 }));
  await fsp.writeFile(join(da!, "secret.txt"), "for the friend only");
  await a!.sync();
  const [owner, friend, stranger] = w.meshes;
  const folder = Buffer.from(a!.replica.folder.folderId).toString("hex");
  const friendReplica = b!.replica.principal;
  const refused = (p: Promise<unknown>) => p.then(() => false, () => true);
  // forged: the friend's replica id, signed with the stranger's own key
  const forged = edSign(null, helloMsg(owner!.id, folder, friendReplica, stranger!.dev), c!.replica.identity.key.priv);
  assert.ok(await refused(stranger!.call(owner!.dev, "pvm-sync-hello", { folder, replica: friendReplica, sig: Buffer.from(forged).toString("base64") })), "forged hello refused");
  // replayed: a true hello of the friend, made for the friend's device
  const real = edSign(null, helloMsg(owner!.id, folder, friendReplica, friend!.dev), b!.replica.identity.key.priv);
  assert.ok(await refused(stranger!.call(owner!.dev, "pvm-sync-hello", { folder, replica: friendReplica, sig: Buffer.from(real).toString("base64") })), "replayed hello refused");
  assert.ok(await refused(stranger!.call(owner!.dev, "pvm-sync-index", { folder, have: {} })), "no index for the stranger");
  // the same true hello from the friend's own device works
  assert.ok(!(await refused(friend!.call(owner!.dev, "pvm-sync-hello", { folder, replica: friendReplica, sig: Buffer.from(real).toString("base64") }))), "the friend's own hello works");
  const r = (await friend!.call(owner!.dev, "pvm-sync-index", { folder, have: {} })) as { items: string[] };
  assert.ok(r.items.length > 0, "the friend reads");
});

test("net: a revoked replica gets nothing written after the revoke", async (t) => {
  const w = await world(["owner", "friend"]);
  t.after(w.done);
  const [a, b] = w.folders;
  const [da, db] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  await a!.persist();
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 100 }), linkFolder(b!, w.meshes[1]!, { pollMs: 100 }));
  await fsp.writeFile(join(da!, "before.txt"), "shared");
  await w.links[0]!.syncNow();
  await until("the friend has before.txt", async () => (await read(db!, "before.txt")) === "shared");
  a!.replica.revoke(b!.replica.principal);
  await a!.persist();
  await fsp.writeFile(join(da!, "after.txt"), "not for the friend");
  await w.links[0]!.syncNow();
  for (let i = 0; i < 3; i++) await w.links[1]!.syncNow();
  assert.ok(!existsSync(join(db!, "after.txt")), "nothing new reaches a revoked replica");
});

test("net: a replica that comes back after the link looked is met with no polling", async (t) => {
  const w = await world(["a", "b"]);
  t.after(w.done);
  if (typeof (w.meshes[0] as { onMembers?: unknown }).onMembers !== "function") return t.skip("hromada before 5.6");
  const [a, b] = w.folders;
  const [, db] = w.dirs;
  a!.replica.grant(b!.replica.principal, RIGHTS.read | RIGHTS.write);
  await a!.persist();
  await b!.receive(a!.replica.records(), a!.replica.stubs()); // b knows it may write
  await fsp.writeFile(join(db!, "x.txt"), "from b");
  await b!.sync();
  await w.meshes[1]!.stop(); // b is away when a's link starts
  // a polls once at the start and then not for an hour: only the mesh's member event can tell it b is back
  w.links.push(linkFolder(a!, w.meshes[0]!, { pollMs: 3_600_000 }));
  await new Promise((r) => setTimeout(r, 300));
  const again = await joinMesh(w.meshes[0]!.createInvite(), { dir: join(await tmp(), "mesh-b2"), name: "b2" });
  w.meshes[1] = again;
  w.links.push(linkFolder(b!, again, { pollMs: 3_600_000 }));
  await until("a holds b's x.txt", () => a!.replica.view().has("x.txt"), 15_000);
});

test("net: the link listens to mesh.onMembers (hromada 5.6), pulls from a member it hears of, retries one it could not meet, and stops listening on stop", async () => {
  const dir = await tmp();
  const meshId = "fake-mesh";
  const folder = await SyncFolder.create(dir, { meshId: new TextEncoder().encode(meshId) });
  let listener: ((m: { dev: string }[]) => void) | undefined;
  let members: { dev: string }[] = [];
  const called: string[] = [];
  const mesh = {
    id: meshId,
    dev: "me",
    members: () => members,
    serve: () => {},
    call: async (target: string, method: string) => {
      called.push(target + " " + method);
      throw new Error("gone");
    },
    onMembers(fn: (m: { dev: string }[]) => void) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  };
  const link = linkFolder(folder, mesh, { pollMs: 3_600_000 });
  assert.ok(listener, "subscribed");
  members = [{ dev: "newcomer" }];
  listener!(members);
  await until("a hello to the newcomer", () => called.includes("newcomer pvm-sync-hello"), 5000);
  // the hello failed ("gone"): with no polling and no further event the link still tries again, soon
  await until("a second try", () => called.filter((c) => c === "newcomer pvm-sync-hello").length >= 2, 5000);
  link.stop();
  assert.equal(listener, undefined, "unsubscribed on stop");
  await folder.close();
});
