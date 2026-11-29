// Stage 0.5: the modes of a replica (PLAN.md 4) on real folders - both, send, receive; override and revert.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder, type FolderMode } from "../src/disk/folder.js";

const meshId = new TextEncoder().encode("modes");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-modes-"));
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);
const list = async (d: string) => (await fsp.readdir(d, { recursive: true })).map(String).map((p) => p.split("\\").join("/")).filter((p) => !p.startsWith(".hromada")).sort();

/** Two replicas: `a` (both) and `b` in the mode given, both allowed to write; they meet by handing over records. */
async function pair(mode: FolderMode) {
  const [da, db] = [await tmp(), await tmp()];
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.localChunk(s) });
  const b = await SyncFolder.join(db, { meshId, mode, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s) });
  Object.assign(ref, { a, b });
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const meet = async () => {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      await x.persist();
      await y.receive(x.replica.records(), x.replica.stubs());
    }
  };
  const round = async () => {
    await a.sync();
    await b.sync();
    await meet();
    await a.sync();
    await b.sync();
  };
  await meet();
  return { a, b, da, db, round, done: async () => { await a.close(); await b.close(); } };
}

test("0.5 receive: the network's changes arrive, local ones stay here unannounced", async () => {
  const w = await pair("receive");
  await fsp.writeFile(join(w.da, "report.txt"), "from the laptop");
  await w.round();
  assert.equal(await read(w.db, "report.txt"), "from the laptop", "the network's file arrives");
  await fsp.writeFile(join(w.db, "nas-only.txt"), "made on the NAS");
  await w.round();
  assert.ok(!existsSync(join(w.da, "nas-only.txt")), "a local file of a receive replica is not announced");
  assert.ok(!w.a.replica.view().has("nas-only.txt"));
  // a delete on the laptop lands in the NAS trash
  await fsp.rm(join(w.da, "report.txt"));
  await w.round();
  assert.ok(!existsSync(join(w.db, "report.txt")), "the delete reached the NAS");
  assert.ok(w.b.trashed().some((t) => t.path === "report.txt"), "the NAS keeps it in its trash");
  assert.equal(await read(w.db, "nas-only.txt"), "made on the NAS", "the local file stays");
  await w.done();
});

test("0.5 receive: a local edit that meets the network's edit steps aside as a local copy; revert gives local changes up", async () => {
  const w = await pair("receive");
  await fsp.writeFile(join(w.da, "plan.md"), "v1");
  await w.round();
  await fsp.writeFile(join(w.db, "plan.md"), "edited on the NAS");
  await fsp.writeFile(join(w.da, "plan.md"), "v2 from the laptop");
  await w.round();
  assert.equal(await read(w.db, "plan.md"), "v2 from the laptop", "the network's version is at the path");
  const copies = (await list(w.db)).filter((p) => p.startsWith("plan.local-"));
  assert.equal(copies.length, 1, `one local copy: ${await list(w.db)}`);
  assert.equal(await read(w.db, copies[0]!), "edited on the NAS", "the local edit is kept");
  assert.ok(![...w.a.replica.view().keys()].some((p) => p.includes(".local-")), "and never announced");
  // revert: local changes go to the trash, the network's state comes back
  await fsp.writeFile(join(w.db, "plan.md"), "another local edit");
  await fsp.writeFile(join(w.db, "scratch.txt"), "local");
  await w.b.sync();
  const reverted = await w.b.revert();
  assert.ok(reverted.includes("plan.md") && reverted.includes("scratch.txt"), String(reverted));
  assert.equal(await read(w.db, "plan.md"), "v2 from the laptop");
  assert.ok(!existsSync(join(w.db, "scratch.txt")));
  assert.ok(w.b.trashed().some((t) => t.path === "scratch.txt") && w.b.trashed().some((t) => t.path === "plan.md"), "both kept in the trash");
  await w.done();
});

test("0.5 send: its changes are announced, the others' never written here; override makes its own the newest", async () => {
  const w = await pair("send");
  await fsp.writeFile(join(w.db, "site.html"), "published v1");
  await w.round();
  assert.equal(await read(w.da, "site.html"), "published v1", "a send replica's change is announced");
  await fsp.writeFile(join(w.da, "site.html"), "edited elsewhere");
  await fsp.writeFile(join(w.da, "extra.txt"), "made elsewhere");
  await w.round();
  assert.equal(await read(w.db, "site.html"), "published v1", "the others' edit is not written to a send replica");
  assert.ok(!existsSync(join(w.db, "extra.txt")), "nor their new files");
  const changed = await w.b.override();
  assert.deepEqual(changed.sort(), ["extra.txt", "site.html"]);
  await w.round();
  assert.equal(await read(w.da, "site.html"), "published v1", "the send replica's version is the newest everywhere");
  assert.ok(!existsSync(join(w.da, "extra.txt")) || w.a.trashed().some((t) => t.path === "extra.txt"), "a file it does not have is deleted (to the trash)");
  assert.ok(!existsSync(join(w.da, "extra.txt")));
  await w.done();
});

test("0.5 modes: a mode can change; a bad one is refused", async () => {
  const w = await pair("both");
  assert.equal(w.b.mode, "both");
  w.b.setMode("receive");
  assert.equal(w.b.mode, "receive");
  assert.throws(() => w.b.setMode("all" as FolderMode), /bad_mode|all/);
  await w.done();
});
