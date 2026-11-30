// 0.6: sync({ paths }) - a pass that looks only at the paths a watcher or an editor names.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder, normalizePath } from "../src/disk/folder.js";

const meshId = new TextEncoder().encode("paths");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-paths-"));
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);
const names = (f: SyncFolder) => [...f.replica.view().keys()].sort();

async function pair() {
  const [da, db] = [await tmp(), await tmp()];
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.localChunk(s), mass: { ratio: 1, min: 1e9 } });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), mass: { ratio: 1, min: 1e9 } });
  Object.assign(ref, { a, b });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const hand = async (x: SyncFolder, y: SyncFolder) => {
    await x.persist();
    await y.receive(x.replica.records(), x.replica.stubs());
  };
  return { a, b, da, db, hand, done: async () => { await a.close(); await b.close(); } };
}

test("0.6 paths: normalizePath - separators, ./ and leading /, NFC; .. and other drives refused", () => {
  assert.equal(normalizePath("notes\\2026\\a.md"), "notes/2026/a.md");
  assert.equal(normalizePath("./notes//a.md/"), "notes/a.md");
  assert.equal(normalizePath("/notes/a.md"), "notes/a.md");
  assert.equal(normalizePath("cafe\u0301.md"), "caf\u00e9.md");
  assert.equal(normalizePath("."), "");
  assert.equal(normalizePath("a/../b"), undefined);
  assert.equal(normalizePath("../outside"), undefined);
  assert.equal(normalizePath("C:\\Windows\\x"), undefined);
});

test("0.6 paths: a new file in new folders, an edit, a deleted folder - only the paths given, the same as a full scan", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "keep.md"), "keep");
  await fsp.mkdir(join(w.da, "old", "deep"), { recursive: true });
  await fsp.writeFile(join(w.da, "old", "deep", "x.md"), "x");
  await w.a.sync();
  // the editor reports: a new note in two new folders, keep.md edited, the folder "old" deleted
  await fsp.mkdir(join(w.da, "notes", "2026"), { recursive: true });
  await fsp.writeFile(join(w.da, "notes", "2026", "a.md"), "new");
  await fsp.writeFile(join(w.da, "keep.md"), "kept and edited");
  await fsp.rm(join(w.da, "old"), { recursive: true });
  const r = await w.a.sync({ paths: ["notes\\2026\\a.md", "./keep.md", "old"] });
  assert.deepEqual(r.recorded.sort(), ["keep.md", "notes", "notes/2026", "notes/2026/a.md", "old", "old/deep", "old/deep/x.md"].sort());
  assert.deepEqual(names(w.a), ["keep.md", "notes", "notes/2026", "notes/2026/a.md"]);
  const full = await w.a.sync();
  assert.deepEqual(full.recorded, [], "a full scan finds nothing the paths missed");
  await w.done();
});

test("0.6 paths: a change outside the paths waits for a full scan; paths: [] only applies what came in", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "a.md"), "a");
  await fsp.writeFile(join(w.da, "b.md"), "b");
  await w.a.sync();
  await fsp.writeFile(join(w.da, "b.md"), "b edited, not reported");
  await fsp.writeFile(join(w.da, "a.md"), "a edited");
  const r = await w.a.sync({ paths: ["a.md"] });
  assert.deepEqual(r.recorded, ["a.md"], "only what was named");
  // the other replica's change arrives; paths: [] writes it without looking at the disk
  await w.hand(w.a, w.b);
  await w.b.sync();
  await fsp.writeFile(join(w.db, "c.md"), "from b");
  await w.b.sync();
  await w.hand(w.b, w.a);
  const only = await w.a.sync({ paths: [] });
  assert.deepEqual(only.recorded, []);
  assert.ok(only.applied.includes("c.md"));
  assert.equal(await read(w.da, "c.md"), "from b");
  assert.equal(await read(w.da, "b.md"), "b edited, not reported", "the unreported local edit is untouched");
  const full = await w.a.sync();
  assert.deepEqual(full.recorded, ["b.md"], "the full scan takes it");
  await w.done();
});

test("0.6 paths: .hromada-ignore among the paths scans everything; sync's own paths are skipped", async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "a.log"), "log");
  await fsp.writeFile(join(w.da, "b.md"), "b");
  await w.a.sync();
  await fsp.writeFile(join(w.da, ".hromada-ignore"), "*.log\n");
  await fsp.writeFile(join(w.da, "b.md"), "b edited");
  const r = await w.a.sync({ paths: [".hromada-ignore"] });
  assert.ok(r.recorded.includes("b.md"), "a new rule may reach anything: the whole folder was scanned");
  assert.ok(w.a.replica.view().has("a.log"), "an ignored file is unmanaged here, never a delete for the others");
  const own = await w.a.sync({ paths: [".hromada/key", ".hromada-trash/x", "../outside"] });
  assert.deepEqual(own.recorded, []);
  assert.ok(own.skipped.some((s) => s.path === "../outside"));
  await w.done();
});

test("0.6 paths: a rename that only changes case, given by its old name", { skip: process.platform === "linux" ? "a case-sensitive disk" : false }, async () => {
  const w = await pair();
  await fsp.writeFile(join(w.da, "Foo.md"), "foo");
  await w.a.sync();
  await fsp.rename(join(w.da, "Foo.md"), join(w.da, "foo.md"));
  await w.a.sync({ paths: ["Foo.md"] });
  assert.deepEqual(names(w.a), ["foo.md"]);
  const full = await w.a.sync();
  assert.deepEqual(full.recorded, [], "nothing left for a full scan");
  await w.done();
});

test("0.6 paths: random changes reported by path leave nothing for a full scan (40 worlds)", async () => {
  let seed = 6001;
  const rnd = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let world = 0; world < 40; world++) {
    const d = await tmp();
    const f = await SyncFolder.create(d, { meshId, mass: { ratio: 1, min: 1e9 } });
    const dirs = ["", "a", "a/b", "c"];
    for (let step = 0; step < 12; step++) {
      const touched: string[] = [];
      for (let k = 0, n = 1 + rnd(4); k < n; k++) {
        const dir = dirs[rnd(dirs.length)]!;
        const file = `${dir ? dir + "/" : ""}f${rnd(5)}.md`;
        const op = rnd(5);
        if (op <= 2) {
          await fsp.mkdir(join(d, dir), { recursive: true });
          await fsp.writeFile(join(d, file), `w${world} s${step} k${k} ${rnd(1000)}`);
          touched.push(file);
        } else if (op === 3) {
          await fsp.rm(join(d, file), { force: true });
          touched.push(file);
        } else if (dir) {
          await fsp.rm(join(d, dir), { recursive: true, force: true });
          touched.push(dir);
        }
      }
      await f.sync({ paths: touched });
      const full = await f.sync();
      assert.deepEqual(full.recorded, [], `world ${world} step ${step}: ${touched.join(", ")} -> ${full.recorded.join(", ")}`);
    }
    await f.close();
    assert.ok(existsSync(d));
  }
});

test("0.6 paths: a folder moved in, given by its name alone, brings everything in it", async () => {
  const w = await pair();
  await w.a.sync();
  const outside = await tmp();
  await fsp.mkdir(join(outside, "imported", "x"), { recursive: true });
  await fsp.writeFile(join(outside, "imported", "x", "y.md"), "y");
  await fsp.writeFile(join(outside, "imported", "z.md"), "z");
  await fsp.cp(join(outside, "imported"), join(w.da, "imported"), { recursive: true });
  const r = await w.a.sync({ paths: ["imported"] });
  assert.deepEqual(r.recorded.sort(), ["imported", "imported/x", "imported/x/y.md", "imported/z.md"]);
  assert.deepEqual((await w.a.sync()).recorded, []);
  await w.done();
});

test("0.6 idle passes write neither index.json nor trash.json", async () => {
  const w = await pair();
  await fsp.mkdir(join(w.da, "dir"));
  await fsp.writeFile(join(w.da, "dir", "a.md"), "a");
  await w.a.sync();
  const stamp = async () => (await Promise.all(["index.json", "trash.json"].map((n) => fsp.stat(join(w.da, ".hromada", n)).then((s) => s.mtimeMs, () => 0)))).join(",");
  const before = await stamp();
  await new Promise((r) => setTimeout(r, 50));
  await w.a.sync();
  await w.a.sync({ paths: [] });
  await w.a.sync({ paths: ["dir/a.md", "dir"] });
  assert.equal(await stamp(), before, "nothing changed, nothing written");
  await fsp.writeFile(join(w.da, "dir", "a.md"), "a edited");
  await w.a.sync();
  assert.notEqual(await stamp(), before, "a change is written");
  await w.done();
});
