// 0.5.1: the state outside the synced folder (stateDir) - an app's data folder, another disk.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder, type FolderOptions } from "../src/disk/folder.js";

const meshId = new TextEncoder().encode("statedir");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-sd-"));
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);
const code = (c: string) => (e: { code?: string }) => e.code === c;

/** `a` keeps its state at `stateDir` (outside, or inside its folder); `b` is an ordinary replica. */
async function pair(stateFor: (root: string, other: string) => string, extra: Partial<FolderOptions> = {}) {
  const [da, db, elsewhere] = [await tmp(), await tmp(), await tmp()];
  const sd = stateFor(da, elsewhere);
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, stateDir: sd, fetch: (s) => ref.b!.localChunk(s), ...extra });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s) });
  Object.assign(ref, { a, b });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const round = async () => {
    for (const [x, y] of [[ref.a!, ref.b!], [ref.b!, ref.a!]] as const) {
      await x.sync();
      await x.persist();
      await y.receive(x.replica.records(), x.replica.stubs());
      await y.sync();
    }
  };
  return { a, b, da, db, sd, ref, round };
}

test("0.5.1 stateDir: no state file in the folder; files travel; the trash stays in the folder; it opens again", async () => {
  const w = await pair((_r, other) => join(other, "state"));
  assert.ok(!existsSync(join(w.da, ".hromada")), "no .hromada in the folder");
  assert.ok(existsSync(join(w.sd, "folder.json")) && existsSync(join(w.sd, "key")) && existsSync(join(w.sd, "lock")));
  assert.equal(w.a.stateDir, w.sd);
  await fsp.writeFile(join(w.db, "note.md"), "from b");
  await w.round();
  assert.equal(await read(w.da, "note.md"), "from b");
  await fsp.rm(join(w.db, "note.md"));
  await w.round();
  assert.ok(!existsSync(join(w.da, "note.md")));
  assert.ok(existsSync(join(w.da, ".hromada-trash")), "the trash is in the folder (a rename never crosses disks)");
  assert.ok(!existsSync(join(w.sd, ".hromada-trash")));
  assert.deepEqual((await fsp.readdir(w.da)).sort(), [".hromada-trash"], "nothing else of sync's in the folder");
  const principal = w.a.replica.principal;
  await w.a.close();
  const again = await SyncFolder.open(w.da, { meshId, stateDir: w.sd });
  assert.equal(again.replica.principal, principal, "the same replica");
  assert.equal(again.copied, false);
  await assert.rejects(SyncFolder.open(w.da, { meshId }), code("no_marker"), "without stateDir it is not a synced folder");
  await again.close();
  await w.b.close();
});

test("0.5.1 stateDir inside the folder: never synced, never written from a record", async () => {
  const w = await pair((root) => join(root, ".obsidian", "plugins", "sync", "data"));
  await fsp.writeFile(join(w.da, "a.md"), "a");
  await w.round();
  assert.equal(await read(w.db, "a.md"), "a");
  assert.ok(![...w.b.replica.view().keys()].some((p) => p.toLowerCase().includes("plugins/sync/data")), "the state is not announced");
  // b writes files at the state folder's path: a refuses them there (b may hold them, they are ordinary files for it)
  await fsp.mkdir(join(w.db, ".obsidian", "plugins", "sync", "data"), { recursive: true });
  await fsp.writeFile(join(w.db, ".obsidian", "plugins", "sync", "data", "key"), "planted");
  await fsp.writeFile(join(w.db, ".obsidian", "plugins", "sync", "data", "Extra.txt"), "planted");
  const keyBefore = await read(w.sd, "key");
  await w.round();
  assert.equal(await read(w.sd, "key"), keyBefore, "the key is untouched");
  assert.ok(!existsSync(join(w.sd, "Extra.txt")), "nothing written into the state folder");
  await w.a.close();
  await w.b.close();
});

test("0.5.1 stateDir: a folder that is gone, or another one at its path, pauses - nothing is taken as deleted", async () => {
  const w = await pair((_r, other) => join(other, "state"));
  await fsp.writeFile(join(w.da, "keep.md"), "keep");
  await w.round();
  assert.equal(await read(w.db, "keep.md"), "keep");
  await w.a.close();
  // the disk is unmounted: the folder is not there
  const parked = w.da + "-parked";
  await fsp.rename(w.da, parked);
  await assert.rejects(SyncFolder.open(w.da, { meshId, stateDir: w.sd }), code("root_changed"));
  // its empty mount point appears at the same path
  await fsp.mkdir(w.da);
  await assert.rejects(SyncFolder.open(w.da, { meshId, stateDir: w.sd }), code("root_changed"));
  await fsp.rmdir(w.da);
  // the disk comes back: it opens, the file is still everywhere
  await fsp.rename(parked, w.da);
  const back = await SyncFolder.open(w.da, { meshId, stateDir: w.sd });
  w.ref.a = back;
  assert.equal(back.copied, false);
  await w.round();
  assert.equal(await read(w.db, "keep.md"), "keep", "nothing was deleted on the other replica");
  // while open: the folder goes away under it - the pass pauses
  await fsp.rename(w.da, parked);
  await assert.rejects(back.sync(), code("root_changed"));
  await fsp.mkdir(w.da);
  await assert.rejects(back.sync(), code("root_changed"));
  await fsp.rmdir(w.da);
  await fsp.rename(parked, w.da);
  await back.close();
  await w.b.close();
});

test("0.5.1 stateDir: confirmRoot takes a replaced folder as a copy, and a moved one at its new path", async () => {
  const w = await pair((_r, other) => join(other, "state"));
  const principal = w.a.replica.principal;
  await w.a.close();
  // moved (same disk, same folder): refused at the new path until confirmed; then the same replica
  const moved = w.da + "-moved";
  await fsp.rename(w.da, moved);
  await assert.rejects(SyncFolder.open(moved, { meshId, stateDir: w.sd }), code("root_changed"));
  const m = await SyncFolder.open(moved, { meshId, stateDir: w.sd, confirmRoot: true });
  assert.equal(m.copied, false);
  assert.equal(m.replica.principal, principal, "a move keeps the replica");
  await m.close();
  const m2 = await SyncFolder.open(moved, { meshId, stateDir: w.sd });
  await m2.close();
  // replaced by another folder at the same path: confirmed, it is a copy with a new identity
  // (made while the old one still exists: a folder deleted and made again at once can get the same inode back - ext4
  // does - and then nothing can tell them apart; a disk unmounted under its mount point has another device anyway)
  const other = await tmp();
  await fsp.rm(moved, { recursive: true });
  await fsp.rename(other, moved);
  await assert.rejects(SyncFolder.open(moved, { meshId, stateDir: w.sd }), code("root_changed"));
  const c = await SyncFolder.open(moved, { meshId, stateDir: w.sd, confirmRoot: true });
  assert.equal(c.copied, true);
  assert.notEqual(c.replica.principal, principal);
  await c.close();
  await w.b.close();
});

test("0.5.1 stateDir: the folder itself is refused, by any name", async () => {
  const d = await tmp();
  await assert.rejects(SyncFolder.create(d, { meshId, stateDir: d }), code("bad_state_dir"));
  await assert.rejects(SyncFolder.create(d, { meshId, stateDir: join(d, "x", "..") }), code("bad_state_dir"));
  const link = join(await tmp(), "link");
  await fsp.symlink(d, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(SyncFolder.create(d, { meshId, stateDir: link }), code("bad_state_dir"));
  assert.ok(!existsSync(join(d, "key")) && !existsSync(join(d, "folder.json")), "nothing written");
});

/** The state folder inside the folder, named so that a plain path comparison misses it: it must still be sync's own. */
async function plantedStaysOut(rootFor: (real: string) => Promise<string>, stateRel: string) {
  const real = await tmp();
  const root = await rootFor(real);
  const sd = join(real, ...stateRel.split("/")); // by the real path, while the folder is opened by another
  const db = await tmp();
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(root, { meshId, stateDir: sd, fetch: (s) => ref.b!.localChunk(s) });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s) });
  Object.assign(ref, { a, b });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const round = async () => {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      await x.sync();
      await x.persist();
      await y.receive(x.replica.records(), x.replica.stubs());
      await y.sync();
    }
  };
  await fsp.writeFile(join(real, "a.md"), "a");
  await round();
  assert.equal(await read(db, "a.md"), "a");
  assert.ok(![...b.replica.view().keys()].some((p) => p.toLowerCase().startsWith(stateRel.toLowerCase())), `the state is not announced: ${[...b.replica.view().keys()]}`);
  await fsp.mkdir(join(db, ...stateRel.split("/")), { recursive: true });
  await fsp.writeFile(join(db, ...stateRel.split("/"), "key"), "planted");
  const before = await read(sd, "key");
  await round();
  assert.equal(await read(sd, "key"), before, "the key is untouched");
  await a.close();
  await b.close();
}

test("0.5.1 stateDir inside: the folder opened through a link, the state named by its real path", async () => {
  // a link to the folder itself is refused (not_a_folder); a link on the way to it is common (/tmp on macOS, a mapped
  // folder): the folder is opened through it, the state named by the real path
  await plantedStaysOut(async (real) => {
    const link = join(await tmp(), "via");
    await fsp.symlink(dirname(real), link, process.platform === "win32" ? "junction" : "dir");
    return join(link, basename(real));
  }, ".obsidian/data");
});

test("0.5.1 stateDir inside: a folder whose name starts with two dots", async () => {
  await plantedStaysOut(async (real) => real, "..state");
});

test("0.5.1 stateDir: override and revert pause too when the folder is gone", async () => {
  const w = await pair((_r, other) => join(other, "state"));
  await fsp.writeFile(join(w.da, "keep.md"), "keep");
  await w.round();
  const parked = w.da + "-parked";
  await fsp.rename(w.da, parked);
  await fsp.mkdir(w.da);
  await fsp.writeFile(join(w.da, "foreign.txt"), "not ours"); // another folder at the path, with a file of its own
  await assert.rejects(w.a.override(), code("root_changed"));
  await assert.rejects(w.a.revert(), code("root_changed"));
  assert.equal(await read(w.da, "foreign.txt"), "not ours", "revert left the other folder alone");
  await fsp.rm(join(w.da, "foreign.txt"));
  assert.ok(w.a.replica.view().has("keep.md"), "nothing recorded as deleted");
  await fsp.rmdir(w.da);
  await fsp.rename(parked, w.da);
  // the disk is back: nothing was touched - no change to record, the file still there and announced
  const rep = await w.a.sync();
  assert.deepEqual([rep.recorded, rep.trashed], [[], []], JSON.stringify(rep));
  assert.equal(await read(w.da, "keep.md"), "keep");
  await w.a.close();
  await w.b.close();
});
