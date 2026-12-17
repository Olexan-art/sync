// 0.6.6: what 0.6.5's review left: a watched link starts with a whole pass, a crash keeps its trash items, a lock left by
// another boot does not hold the folder.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { nodeFs } from "../src/disk/fs.js";
import { linkFolder, type MeshLike } from "../src/net/transport.js";

const meshId = new TextEncoder().encode("fixes-066");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-066-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  for (const t0 = Date.now(); !ok(); await sleep(25)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
};

test("0.6.6 link: watching starts with a whole pass - what changed while the program was closed is recorded", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await f.sync();
  await fsp.writeFile(join(d, "while-closed.txt"), "1");
  const alone = { id: "fixes-066", dev: "a", name: "a", members: () => [], serve() {}, call: async () => ({}) } as unknown as MeshLike;
  const l = linkFolder(f, alone, { watch: { debounceMs: 50 } });
  await until("the file written while closed", () => f.replica.view().has("while-closed.txt"));
  await l.close();
});

test("0.6.6 disk: a crash after files went to the trash, before the trash list was written, keeps them as trash items", async () => {
  const da = await tmp(), db = await tmp();
  const a = await SyncFolder.create(da, { meshId });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  a.useFetch((s) => b.localChunk(s));
  b.useFetch((s) => a.localChunk(s));
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const give = async (x: SyncFolder, y: SyncFolder) => { await x.persist(); await y.receive(x.replica.records(), x.replica.stubs()); };
  for (const n of ["gone.txt", "edited.txt"]) await fsp.writeFile(join(da, n), `${n} v1`);
  await a.sync();
  await give(a, b);
  await b.sync();
  await fsp.rm(join(da, "gone.txt"));
  await fsp.writeFile(join(da, "edited.txt"), "edited v2");
  await a.sync();
  await give(a, b);
  // the pass dies when it writes its index: the files are in the trash, the list never written
  (b as unknown as { fs: typeof nodeFs }).fs = { ...nodeFs, writeDurable: async (p, data) => (p.endsWith("index.json") ? Promise.reject(new Error("the process is gone")) : nodeFs.writeDurable(p, data)) };
  await assert.rejects(b.sync());
  await fsp.rm(join(db, ".hromada", "lock"));
  const again = await SyncFolder.open(db, { meshId });
  assert.deepEqual(again.trashed().map((t) => t.path).sort(), ["edited.txt", "gone.txt"]);
  assert.equal((await again.pruneTrash({ maxAgeMs: -1 })).length, 2, "and they go when their time comes");
  await again.close();
});

test("0.6.6 disk: a lock left by an earlier boot is taken over, even when its pid belongs to a running program now", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await f.close();
  const lock = join(d, ".hromada", "lock");
  await fsp.writeFile(lock, String(process.pid)); // a pid that is alive: this very process
  await fsp.writeFile(join(d, ".hromada", "lock.boot"), "at:1");
  const g = await SyncFolder.open(d, { meshId });
  await g.close();
  // this boot: still locked, and a lock with no boot beside it (made before 0.6.6) too
  const h = await SyncFolder.open(d, { meshId });
  const mark = await fsp.readFile(join(d, ".hromada", "lock.boot"), "utf8");
  await h.close();
  await fsp.writeFile(lock, String(process.pid));
  await fsp.writeFile(join(d, ".hromada", "lock.boot"), mark);
  await assert.rejects(SyncFolder.open(d, { meshId }), { code: "locked" });
  await fsp.rm(join(d, ".hromada", "lock.boot"));
  await assert.rejects(SyncFolder.open(d, { meshId }), { code: "locked" });
});
