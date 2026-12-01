// 0.6.4: what an app with shared folders needs - canWrite/canRead per member, the owner's signed limits (a file
// larger than the folder allows is neither recorded nor fetched), and a guard before the network's changes are written.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import { RIGHTS } from "../src/record.js";
import { SyncFolder, type ApplyPlan } from "../src/disk/folder.js";
import { verifyLimits } from "../src/disk/limits.js";
import { accept, onOffer, syncFolder, type Offer, type SyncLink } from "../src/net/transport.js";

const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-spaces-"));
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

test("0.6.4 canWrite / canRead: a writer, a reader, a device not known yet; a write right that ends", async (t) => {
  const w = await meshes(["owner", "editor", "reader"]);
  t.after(w.done);
  const [o, e, r] = w.ms;
  const offers = new Map<string, Offer>();
  onOffer(e!, (x) => offers.set("editor", x));
  onOffer(r!, (x) => offers.set("reader", x));
  const d = await tmp();
  await fsp.writeFile(join(d, "a.txt"), "a");
  const end = Date.now() + 4000;
  const own = await syncFolder(o!, { path: d, with: { editor: { mode: "both", until: end }, reader: "receive" }, pollMs: 100 });
  w.links.push(own);
  assert.equal(own.canWrite(e!.dev), false, "not before its replica said hello");
  await until("both offers", () => offers.size === 2);
  const le = await accept(e!, offers.get("editor")!, { path: await tmp(), pollMs: 100 });
  const lr = await accept(r!, offers.get("reader")!, { path: await tmp(), pollMs: 100 });
  w.links.push(le, lr);
  await until("the editor may write", async () => { await own.syncNow(); return own.canWrite(e!.dev); });
  await until("the reader may read", async () => { await own.syncNow(); return own.canRead(r!.dev); });
  assert.equal(own.canWrite(r!.dev), false, "the reader may not write");
  assert.ok(own.replicaOf(e!.dev));
  // on the editor's side too: the owner may write, the reader may not
  await until("the editor knows them", async () => { await le.syncNow(); return le.canWrite(o!.dev) && le.canRead(r!.dev) && !le.canWrite(r!.dev); });
  assert.equal(own.canWrite(e!.dev, end + 1), false, "the write right ends with its until");
});

test("0.6.4 limits: signed by the owner, carried by the invitation; a file over them is neither recorded nor written", async (t) => {
  const w = await meshes(["owner", "guest"]);
  t.after(w.done);
  const [o, g] = w.ms;
  const offers: Offer[] = [];
  onOffer(g!, (x) => offers.push(x));
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId: new TextEncoder().encode(o!.id) });
  const signed = await f.setLimits({ maxFileBytes: 1000 });
  assert.ok(verifyLimits(f.replica.folder.folderId, f.replica.folder.owner, signed));
  assert.ok(!verifyLimits(f.replica.folder.folderId, f.replica.folder.owner, { ...signed, maxFileBytes: 10_000 }), "changed: not the owner's");
  await f.close();
  await fsp.writeFile(join(d, "small.txt"), "small");
  await fsp.writeFile(join(d, "big.bin"), Buffer.alloc(5000, 1));
  const own = await syncFolder(o!, { path: d, id: Buffer.from(f.replica.folder.folderId).toString("hex"), with: { guest: "both" }, pollMs: 100 });
  w.links.push(own);
  const rep = await own.syncNow();
  assert.ok(rep.skipped.some((s) => s.path === "big.bin" && /larger than this folder allows/.test(s.reason)), "not recorded");
  await until("the offer", () => offers.length > 0);
  assert.equal(offers[0]!.limits?.maxFileBytes, 1000, "the invitation carries the limits");
  const dg = await tmp();
  const lg = await accept(g!, offers[0]!, { path: dg, pollMs: 100 });
  w.links.push(lg);
  assert.equal(lg.folder.limits.maxFileBytes, 1000, "kept by the guest");
  await until("small.txt at the guest", async () => (await read(dg, "small.txt")) === "small");
  // the guest writes a big one: it stays on the guest's disk
  await fsp.writeFile(join(dg, "huge.bin"), Buffer.alloc(3000, 2));
  const gr = await lg.syncNow();
  assert.ok(gr.skipped.some((s) => s.path === "huge.bin"), "the guest does not record it either");
  await new Promise((r) => setTimeout(r, 800));
  await own.syncNow();
  assert.ok(!existsSync(join(d, "huge.bin")));
  assert.ok(!existsSync(join(dg, "big.bin")));
});

test("0.6.4 limits: an invitation with limits that are not the owner's is refused; a replica without limits ignores none", async (t) => {
  const w = await meshes(["owner", "guest"]);
  t.after(w.done);
  const [o, g] = w.ms;
  const offers: Offer[] = [];
  onOffer(g!, (x) => offers.push(x));
  const f = await SyncFolder.create(await tmp(), { meshId: new TextEncoder().encode(o!.id) });
  const forged = { maxFileBytes: 1, sig: "00".repeat(64) };
  await assert.rejects(o!.call(g!.dev, "pvm-sync-offer", { folder: Buffer.from(f.replica.folder.folderId).toString("hex"), owner: f.replica.folder.owner, mode: "both", rights: RIGHTS.read | RIGHTS.write, limits: forged }), /bad_request|failed/);
  assert.equal(offers.length, 0);
  await assert.rejects(SyncFolder.join(await tmp(), { meshId: new TextEncoder().encode(o!.id), folderId: f.replica.folder.folderId, owner: f.replica.folder.owner, limits: forged }), (e: { code?: string }) => e.code === "bad_limits");
  assert.deepEqual(f.limits, {});
  await f.close();
});

test("0.6.4 beforeApply: the app sees what a pass would do and can pause it; the changes come once it lets them", async (t) => {
  const meshId = new TextEncoder().encode("m");
  const [da, db] = [await tmp(), await tmp()];
  let allow = true;
  const plans: ApplyPlan[] = [];
  const ref: { a?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId });
  ref.a = a;
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), beforeApply: (p) => { plans.push(p); return allow; } });
  t.after(async () => { await a.close(); await b.close(); });
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const exchange = async () => { await a.persist(); await b.persist(); await b.receive(a.replica.records(), a.replica.stubs()); await a.receive(b.replica.records(), b.replica.stubs()); };
  for (let i = 0; i < 5; i++) await fsp.writeFile(join(da, `n${i}.txt`), "x".repeat(10));
  await a.sync();
  await exchange();
  await b.sync();
  assert.ok(existsSync(join(db, "n4.txt")), "written when allowed");
  const first = plans.find((p) => p.writes > 0)!;
  assert.equal(first.writes, 5);
  assert.equal(first.bytes, 50);
  // a deletes everything: the app on b pauses it
  allow = false;
  for (let i = 0; i < 5; i++) await fsp.rm(join(da, `n${i}.txt`));
  await a.sync({ confirmMass: true });
  await exchange();
  const r2 = await b.sync();
  const last = plans.at(-1)!;
  assert.equal(last.deletes, 5);
  assert.equal(last.deleted.length, 5);
  assert.ok(r2.skipped.some((s) => /^paused/.test(s.reason)));
  assert.ok(existsSync(join(db, "n0.txt")), "nothing deleted while paused");
  allow = true;
  await b.sync();
  assert.ok(!existsSync(join(db, "n0.txt")), "deleted once allowed");
});

test("0.6.4 limits: a file over them is not read on any pass (nor taken for a delete), and override() keeps to them", async (t) => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId: new TextEncoder().encode("m") });
  t.after(() => f.close());
  await f.setLimits({ maxFileBytes: 1000 });
  await fsp.writeFile(join(d, "big.bin"), Buffer.alloc(5000, 1));
  await fsp.writeFile(join(d, "small.txt"), "small");
  const hashed: string[] = [];
  const inner = f as unknown as { hash: (abs: string) => Promise<unknown> };
  const orig = inner.hash.bind(f);
  inner.hash = (abs: string) => { hashed.push(abs); return orig(abs); };
  for (let i = 0; i < 3; i++) await f.sync({ full: true });
  assert.ok(!hashed.some((x) => x.endsWith("big.bin")), "never read");
  assert.ok(hashed.some((x) => x.endsWith("small.txt")));
  assert.ok(!f.replica.view().has("big.bin"), "not recorded");
  assert.ok(existsSync(join(d, "big.bin")), "and not deleted");
  const out = await f.override();
  assert.ok(!out.includes("big.bin"), "override() does not record it either");
  assert.ok(!f.replica.view().has("big.bin"));
});

test("0.6.4 beforeApply: not asked when nothing would change; ignored paths do not count", async (t) => {
  const meshId = new TextEncoder().encode("m");
  const [da, db] = [await tmp(), await tmp()];
  const plans: ApplyPlan[] = [];
  const ref: { a?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId });
  ref.a = a;
  await fsp.writeFile(join(db, ".hromada-ignore"), "skip/\n");
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), beforeApply: (p) => { plans.push(p); return true; } });
  t.after(async () => { await a.close(); await b.close(); });
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const exchange = async () => { await a.persist(); await b.persist(); await b.receive(a.replica.records(), a.replica.stubs()); await a.receive(b.replica.records(), b.replica.stubs()); };
  await b.sync();
  await b.sync();
  assert.equal(plans.length, 0, "nothing to write: not asked");
  await fsp.mkdir(join(da, "skip"));
  await fsp.writeFile(join(da, "skip", "x.txt"), "x".repeat(100));
  await fsp.writeFile(join(da, "keep.txt"), "k".repeat(7));
  await a.sync();
  await exchange();
  await b.sync();
  const p = plans.at(-1)!;
  assert.equal(p.writes, 1, "the ignored file does not count");
  assert.equal(p.bytes, 7);
});
