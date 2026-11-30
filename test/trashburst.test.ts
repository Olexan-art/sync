// 0.6.1: a burst of replacements from the network keeps the version from before the burst in the trash, not every
// in-between version of someone typing on another computer.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";

const meshId = new TextEncoder().encode("trashburst");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-burst-"));

async function pair(trashBurstMs?: number) {
  const [da, db] = [await tmp(), await tmp()];
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.localChunk(s) });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), ...(trashBurstMs !== undefined ? { trashBurstMs } : {}) });
  Object.assign(ref, { a, b });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  /** a saves the note; b takes it */
  const save = async (text: string) => {
    await fsp.writeFile(join(da, "note.md"), text);
    await a.sync();
    await a.persist();
    await b.receive(a.replica.records(), a.replica.stubs());
    await b.sync();
  };
  const kept = async () => Promise.all(b.trashed().filter((t) => t.path === "note.md").map((t) => fsp.readFile(join(db, t.trash), "utf8")));
  return { a, b, db, save, kept, done: async () => { await a.close(); await b.close(); } };
}

test("0.6.1 trash: typing on another computer keeps the version from before the burst, not every save", async () => {
  const w = await pair(60_000);
  await w.save("v1 before typing");
  for (const v of ["v2 typing", "v3 typing.", "v4 typing..", "v5 done"]) await w.save(v);
  assert.equal(await fsp.readFile(join(w.db, "note.md"), "utf8"), "v5 done", "the newest version is on disk");
  assert.deepEqual(await w.kept(), ["v1 before typing"], "the trash keeps the version from before the burst, once");
  const files = await fsp.readdir(join(w.db, ".hromada-trash"), { recursive: true });
  assert.equal(files.filter((f) => String(f).includes("note.md")).length, 1, "and no file of an in-between version is left");
  await w.done();
});

test("0.6.1 trash: off by default - every replaced version kept; a pause longer than trashBurstMs starts a new burst", async () => {
  const all = await pair();
  await all.save("v1");
  for (const v of ["v2", "v3", "v4"]) await all.save(v);
  assert.deepEqual((await all.kept()).sort(), ["v1", "v2", "v3"]);
  await all.done();
  const slow = await pair(40);
  await slow.save("v1");
  await slow.save("v2");
  await new Promise((r) => setTimeout(r, 80));
  await slow.save("v3");
  assert.deepEqual((await slow.kept()).sort(), ["v1", "v2"], "the version before each burst is kept");
  await slow.done();
});
