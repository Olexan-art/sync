// 0.6.2: a held path - an app keeping it in step another way for a while (two editors joined live) - is neither recorded
// nor written from the network; at the first pass after its release both go on, and when both sides end with the same
// bytes no conflict copy is made.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";

const meshId = new TextEncoder().encode("hold");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-hold-"));

async function pair() {
  const [da, db] = [await tmp(), await tmp()];
  const held = { a: new Set<string>(), b: new Set<string>() };
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.localChunk(s), hold: (p) => held.a.has(p) });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), hold: (p) => held.b.has(p) });
  Object.assign(ref, { a, b });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  /** both pass and hand each other everything, twice (so a record that answers another gets across too) */
  const meet = async () => {
    for (let k = 0; k < 2; k++) {
      await a.sync();
      await b.receive(a.replica.records(), a.replica.stubs());
      await b.sync();
      await a.receive(b.replica.records(), b.replica.stubs());
    }
  };
  const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);
  const copies = async (d: string) => (await fsp.readdir(d)).filter((f) => f.includes("sync-conflict"));
  return { a, b, da, db, held, meet, read, copies, done: async () => { await a.close(); await b.close(); } };
}

test("0.6.2 hold: a held path is not recorded, other paths go on, and the change goes at the first pass after release", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "note.md"), "base");
  await w.meet();
  assert.equal(await w.read(w.db, "note.md"), "base");

  w.held.a.add("note.md");
  await fsp.writeFile(join(w.da, "note.md"), "base + typed live");
  await fsp.writeFile(join(w.da, "other.md"), "not held");
  const r = await w.a.sync();
  assert.ok(!r.recorded.includes("note.md"), "the held note is not recorded");
  assert.ok(r.skipped.some((s) => s.path === "note.md" && s.reason.startsWith("held")), "and the report says it is held");
  assert.ok(r.recorded.includes("other.md"), "another path is recorded as usual");
  await w.meet();
  assert.equal(await w.read(w.db, "note.md"), "base", "nothing of the held note went out");
  assert.equal(await w.read(w.db, "other.md"), "not held");

  w.held.a.clear();
  await w.meet();
  assert.equal(await w.read(w.db, "note.md"), "base + typed live", "released: the change went at the next pass");
  await w.done();
});

test("0.6.2 hold: the network's version is not written to a held path, and is at the first pass after release", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "note.md"), "base");
  await w.meet();

  w.held.a.add("note.md");
  await fsp.writeFile(join(w.db, "note.md"), "edited on b");
  await w.b.sync();
  await w.a.receive(w.b.replica.records(), w.b.replica.stubs());
  const r = await w.a.sync();
  assert.equal(await w.read(w.da, "note.md"), "base", "a held path is not written");
  assert.ok(r.skipped.some((s) => s.path === "note.md" && s.reason === "held (applied when released)"));

  w.held.a.clear();
  await w.a.sync();
  assert.equal(await w.read(w.da, "note.md"), "edited on b", "released: the network's version is written");
  await w.done();
});

test("0.6.2 hold: both held, both end with the same bytes - released, no conflict copy anywhere", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "note.md"), "base");
  await w.meet();

  w.held.a.add("note.md");
  w.held.b.add("note.md");
  // a live session: both editors save the same text, at different times
  await fsp.writeFile(join(w.da, "note.md"), "base, written together");
  await w.meet();
  await fsp.writeFile(join(w.db, "note.md"), "base, written together");
  await w.meet();

  w.held.a.clear();
  w.held.b.clear();
  await w.meet();
  assert.equal(await w.read(w.da, "note.md"), "base, written together");
  assert.equal(await w.read(w.db, "note.md"), "base, written together");
  assert.deepEqual(await w.copies(w.da), [], "no conflict copy on a");
  assert.deepEqual(await w.copies(w.db), [], "no conflict copy on b");
  await w.done();
});
