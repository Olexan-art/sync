// Stage 0.3: replicas on real folders - two temporary folders, records exchanged in memory, chunks fetched from each
// other. Faults are injected through DiskFs: a crash between any two steps, a full disk, a file changing while read.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { hex } from "../src/enc.js";
import { RIGHTS } from "../src/record.js";
import { SyncError } from "../src/replica.js";
import { SyncFolder, type FolderOptions } from "../src/disk/folder.js";
import { nodeFs, withRetry, type DiskFs } from "../src/disk/fs.js";
import { decodeLog } from "../src/disk/log.js";
import { Ignore } from "../src/disk/ignore.js";
import { cannotCreate } from "../src/disk/paths.js";

const meshId = new TextEncoder().encode("disk-mesh");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-"));
const put = async (dir: string, p: string, text: string | Buffer) => {
  await fsp.mkdir(join(dir, p, ".."), { recursive: true });
  await fsp.writeFile(join(dir, p), text);
};
const read = (dir: string, p: string) => fsp.readFile(join(dir, p), "utf8");
const files = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  const walk = async (rel: string) => {
    for (const e of await fsp.readdir(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === ".hromada" || p === ".hromada-trash") continue;
      if (e.isDirectory()) await walk(p);
      else out.push(p);
    }
  };
  await walk("");
  return out.sort();
};

/** Two folders: a owns, b may write. Chunks travel through fetch. */
async function pair(o: { a?: Partial<FolderOptions>; b?: Partial<FolderOptions> } = {}) {
  const da = await tmp();
  const db = await tmp();
  const ref: { a?: SyncFolder; b?: SyncFolder } = {};
  const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.chunk(s, -1).then(() => undefined).catch(() => undefined), ...o.a });
  ref.a = a;
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => fetchFrom(ref.a!, s), ...o.b });
  ref.b = b;
  (a as unknown as { o: FolderOptions }).o.fetch = (s) => fetchFrom(ref.b!, s);
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  await exchange(a, b);
  return { a, b, da, db };
}
/** A chunk from another folder by SHA-256 (the length comes from that folder's own index). */
async function fetchFrom(f: SyncFolder, s: Uint8Array): Promise<Uint8Array | undefined> {
  return f.localChunk(s);
}
async function exchange(x: SyncFolder, y: SyncFolder) {
  await x.persist();
  await y.persist();
  await y.receive(x.replica.records(), x.replica.stubs());
  await x.receive(y.replica.records(), y.replica.stubs());
}
async function cycle(a: SyncFolder, b: SyncFolder, rounds = 2) {
  for (let i = 0; i < rounds; i++) {
    await a.sync();
    await b.sync();
    await exchange(a, b);
    await a.sync();
    await b.sync();
  }
}

test("disk: files, folders and empty folders reach the other replica; a delete goes to the other side's trash", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "notes.md", "hello");
  await put(da, "deep/inside/data.bin", Buffer.alloc(700_000, 7)); // several chunks
  await fsp.mkdir(join(da, "empty"), { recursive: true });
  await cycle(a, b);
  assert.deepEqual(await files(db), ["deep/inside/data.bin", "notes.md"]);
  assert.equal(await read(db, "notes.md"), "hello");
  assert.ok(existsSync(join(db, "empty")));
  await fsp.rm(join(db, "notes.md"));
  await cycle(a, b);
  assert.ok(!existsSync(join(da, "notes.md")));
  assert.ok(a.trashed().some((t) => t.path === "notes.md"), "the deleted file is in a's trash");
  assert.equal(await fsp.readFile(join(da, a.trashed().find((t) => t.path === "notes.md")!.trash), "utf8"), "hello");
  await a.close();
  await b.close();
});

test("disk: a file edited on both sides keeps both versions on both disks", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "plan.txt", "v1");
  await cycle(a, b);
  await put(da, "plan.txt", "from a");
  await put(db, "plan.txt", "from b, edited later");
  await fsp.utimes(join(db, "plan.txt"), new Date(), new Date(Date.now() + 60_000));
  await cycle(a, b, 3);
  for (const d of [da, db]) {
    const fs = await files(d);
    const texts = await Promise.all(fs.map((p) => read(d, p)));
    assert.ok(texts.includes("from a") && texts.includes("from b, edited later"), `${d}: ${fs.join(", ")}`);
    assert.equal(fs.filter((p) => p.includes("sync-conflict")).length, 1);
  }
  await a.close();
  await b.close();
});

test("disk: ignore rules - built in and .hromada-ignore - keep files out", async () => {
  const { a, b, da, db } = await pair();
  await put(da, ".hromada-ignore", "*.log\nbuild/\n");
  await put(da, "app.log", "noise");
  await put(da, "build/out.js", "x");
  await put(da, "keep.txt", "k");
  await cycle(a, b);
  assert.deepEqual(await files(db), [".hromada-ignore", "keep.txt"]);
  const ig = new Ignore("*.tmp\n!important.tmp\n/root-only.txt\n");
  assert.ok(ig.ignored("a/b.tmp", false) && !ig.ignored("important.tmp", false));
  assert.ok(ig.ignored("root-only.txt", false) && !ig.ignored("sub/root-only.txt", false));
  assert.ok(ig.ignored(".hromada/key", false) && ig.ignored("x.hromada.part", false));
  await a.close();
  await b.close();
});

test("disk: no marker, no run - a folder whose disk is not there is never read as all deleted", async () => {
  const d = await tmp();
  await assert.rejects(SyncFolder.open(d, { meshId }), (e) => e instanceof SyncError && e.code === "no_marker");
  const { a, da } = await pair();
  await put(da, "x.txt", "x");
  await a.sync();
  await fsp.rm(join(da, ".hromada", "folder.json"));
  await assert.rejects(a.sync(), (e) => e instanceof SyncError && e.code === "no_marker");
  await a.close().catch(() => {});
});

test("disk: one process per folder (a lock); a stale lock is taken over", async () => {
  const { a, da } = await pair();
  await assert.rejects(SyncFolder.open(da, { meshId }), (e) => e instanceof SyncError && e.code === "locked");
  await a.close();
  await fsp.writeFile(join(da, ".hromada", "lock"), "999999"); // a process that is gone
  const again = await SyncFolder.open(da, { meshId });
  await again.close();
});

test("disk: a mass delete pauses before it spreads; confirmed, it goes on", async () => {
  const { a, b, da } = await pair();
  for (let i = 0; i < 12; i++) await put(da, `f${i}.txt`, `file ${i}`);
  await cycle(a, b);
  for (let i = 0; i < 12; i++) await fsp.rm(join(da, `f${i}.txt`));
  (a as unknown as { o: FolderOptions }).o.mass = { ratio: 0.5, min: 5 };
  await assert.rejects(a.sync(), (e) => e instanceof SyncError && e.code === "mass_change");
  (a as unknown as { o: FolderOptions }).o.confirmMass = true;
  const r = await a.sync();
  assert.equal(r.recorded.length, 12);
  await a.close();
  await b.close();
});

test("disk: a folder copied elsewhere with its state becomes a new replica, not a clone", async () => {
  const { a, da } = await pair();
  await put(da, "x.txt", "x");
  await a.sync();
  const id = hex(a.replica.replicaId);
  await a.close();
  const copy = await tmp();
  await fsp.cp(da, copy, { recursive: true });
  await fsp.rm(join(copy, ".hromada", "lock"), { force: true });
  const c = await SyncFolder.open(copy, { meshId });
  assert.ok(c.copied);
  assert.notEqual(hex(c.replica.replicaId), id);
  await c.close();
});

test("disk: a torn record log is cut back to its last whole frame", async () => {
  const { a, da } = await pair();
  await put(da, "x.txt", "x");
  await a.sync();
  await a.close();
  const log = join(da, ".hromada", "records.log");
  const before = (await fsp.readFile(log)).length;
  await fsp.appendFile(log, Buffer.from([1, 2, 3, 4, 5, 6, 7]));
  const again = await SyncFolder.open(da, { meshId });
  assert.equal((await fsp.readFile(log)).length, before);
  assert.ok(again.replica.view().has("x.txt"));
  assert.equal(decodeLog(await fsp.readFile(log)).end, before);
  await again.close();
});

/** A DiskFs that fails on chosen calls. */
function faulty(plan: { rename?: number; writeNew?: string; changeOnRead?: string }): DiskFs & { renames: number; dead: boolean } {
  const f = {
    ...nodeFs,
    renames: 0,
    dead: false,
    async rename(a: string, b: string) {
      if (f.dead) throw Object.assign(new Error("the process is gone"), { code: "CRASH" });
      f.renames++;
      if (plan.rename === f.renames) {
        f.dead = true; // a crash: this rename does not happen, nothing after it either
        throw Object.assign(new Error("crash"), { code: "CRASH" });
      }
      return nodeFs.rename(a, b);
    },
    async writeNew(p: string, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
      if (plan.writeNew) throw Object.assign(new Error("no space left on device"), { code: plan.writeNew });
      return nodeFs.writeNew(p, pieces);
    },
    async openRead(p: string) {
      const h = await nodeFs.openRead(p);
      if (!plan.changeOnRead || !p.endsWith(plan.changeOnRead)) return h;
      let once = false;
      return {
        ...h,
        async read(buf: Uint8Array, at: number) {
          const n = await h.read(buf, at);
          if (!once) await fsp.appendFile(p, "+"); // someone writes to it while it is read
          once = true;
          return n;
        },
      };
    },
    async appendDurable(p: string, d: Uint8Array) {
      if (f.dead) throw Object.assign(new Error("the process is gone"), { code: "CRASH" });
      return nodeFs.appendDurable(p, d);
    },
  };
  return f;
}

test("disk: a crash at any step of a replace leaves the old file or the new one, never none", async () => {
  for (const step of [1, 2]) {
    const { a, b, da, db } = await pair();
    await put(da, "doc.txt", "old");
    await cycle(a, b);
    await put(da, "doc.txt", "new");
    await a.sync();
    await exchange(a, b);
    // b applies the new version and crashes at rename number `step` (1: old file to the trash, 2: new file in place)
    const f = faulty({ rename: step });
    (b as unknown as { fs: DiskFs }).fs = f;
    await b.sync().catch(() => {});
    // the process is gone; a new one opens the folder (its lock is stale)
    await fsp.rm(join(db, ".hromada", "lock"), { force: true });
    const b2 = await SyncFolder.open(db, { meshId, fetch: (s) => fetchFrom(a, s) });
    assert.ok(existsSync(join(db, "doc.txt")), `step ${step}: the file is there`);
    assert.ok(["old", "new"].includes(await read(db, "doc.txt")), `step ${step}`);
    await b2.sync();
    await exchange(a, b2);
    await b2.sync();
    assert.equal(await read(db, "doc.txt"), "new", `step ${step}: and syncing finishes the job`);
    assert.ok(!(await fsp.readdir(db)).some((n) => n.endsWith(".hromada.part")), "no part left");
    await a.close();
    await b2.close();
  }
});

test("disk: a full disk while receiving leaves the old file whole and no part behind", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "doc.txt", "old");
  await cycle(a, b);
  await put(da, "doc.txt", "new and longer");
  await a.sync();
  await exchange(a, b);
  (b as unknown as { fs: DiskFs }).fs = faulty({ writeNew: "ENOSPC" });
  const r = await b.sync();
  assert.ok(r.skipped.some((s) => s.path === "doc.txt" && s.reason.startsWith("ENOSPC")));
  assert.equal(await read(db, "doc.txt"), "old");
  assert.ok(!(await fsp.readdir(db)).some((n) => n.endsWith(".hromada.part")));
  (b as unknown as { fs: DiskFs }).fs = nodeFs;
  await b.sync();
  assert.equal(await read(db, "doc.txt"), "new and longer");
  await a.close();
  await b.close();
});

test("disk: a file that keeps changing while it is read is left for the next scan, not recorded half", async () => {
  const { a, b, da } = await pair();
  await put(da, "growing.log.txt", "start");
  (a as unknown as { fs: DiskFs }).fs = faulty({ changeOnRead: "growing.log.txt" });
  const r = await a.sync();
  assert.ok(r.skipped.some((s) => s.path === "growing.log.txt" && s.reason.includes("changing")));
  assert.ok(!a.replica.view().has("growing.log.txt"));
  (a as unknown as { fs: DiskFs }).fs = nodeFs;
  await a.sync();
  assert.ok(a.replica.view().has("growing.log.txt"));
  await a.close();
  await b.close();
});

test("disk: a local edit is never overwritten by an incoming version - it becomes a conflict instead", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "same.txt", "base");
  await cycle(a, b);
  await put(da, "same.txt", "a's edit");
  await a.sync();
  await exchange(a, b);
  await put(db, "same.txt", "b's edit, made before b saw a's"); // b has not synced yet
  await b.sync();
  await exchange(a, b);
  await cycle(a, b);
  const texts = await Promise.all((await files(db)).map((p) => read(db, p)));
  assert.ok(texts.includes("a's edit") && texts.includes("b's edit, made before b saw a's"));
  await a.close();
  await b.close();
});

test("disk: names this platform cannot hold, and names that differ only in case, are skipped with a reason", async () => {
  const { a, b, da } = await pair({ b: { platform: "win32" } });
  await put(da, "report.txt", "r");
  // a name Windows reserves, written as a record (a Linux machine could hold such a file)
  a.replica.write("con.txt", { type: "file", size: 1, mtime: 1, sha256: new Uint8Array(32), chunks: [{ len: 1, sha: new Uint8Array(32) }] });
  await a.sync();
  await exchange(a, b);
  const r = await b.sync();
  assert.ok(r.skipped.some((s) => s.path === "con.txt" && s.reason.includes("reserves")));
  assert.equal(cannotCreate("a/b:c.txt", "win32"), "a character Windows does not allow");
  assert.equal(cannotCreate("a/b:c.txt", "linux"), undefined);
  await a.close();
  await b.close();
});

test("disk: links and junctions are not followed", async () => {
  const { a, b, da, db } = await pair();
  const outside = await tmp();
  await put(outside, "secret.txt", "outside the folder");
  await fsp.symlink(outside, join(da, "link"), "junction");
  const r = await a.sync();
  assert.ok(r.skipped.some((s) => s.path === "link" && s.reason.includes("link")));
  await cycle(a, b);
  assert.ok(!existsSync(join(db, "link")));
  await a.close();
  await b.close();
});

test("disk: on a case-insensitive disk two names that differ only in case are not both written", async () => {
  const { a, b, db } = await pair();
  const probe = join(db, ".hromada", "ProbeCase");
  await fsp.writeFile(probe, "");
  const insensitive = existsSync(join(db, ".hromada", "probecase"));
  await fsp.rm(probe);
  if (!insensitive) return; // Linux: both names are fine
  await put(db, "Readme.md", "one, already on this disk");
  await b.sync();
  // a Linux machine holds README.md beside it: recorded as a version of another path
  const two = Buffer.from("two");
  const h = createHash("sha256").update(two).digest();
  a.replica.write("README.md", { type: "file", size: 3, mtime: 1, sha256: h, chunks: [{ len: 3, sha: h }] });
  await a.sync();
  await exchange(a, b);
  const r = await b.sync();
  assert.ok(r.skipped.some((s) => s.path === "README.md" && s.reason.includes("only in case")), JSON.stringify(r.skipped));
  assert.equal(await read(db, "Readme.md"), "one, already on this disk", "the name already on the disk keeps its file");
  await a.close();
  await b.close();
});

test("disk: the record log compacts to a snapshot, and the folder opens the same afterwards", async () => {
  const { a, b, da } = await pair();
  for (let i = 0; i < 20; i++) {
    await put(da, "often.txt", `version ${i}`);
    await a.sync();
  }
  const before = hex(a.replica.view().get("often.txt")!.sha256!);
  const r = await a.compact();
  assert.ok(r.after < r.before, `${r.after} < ${r.before}`);
  await a.close();
  const again = await SyncFolder.open(da, { meshId });
  assert.equal(hex(again.replica.view().get("often.txt")!.sha256!), before);
  await again.close();
  await b.close();
});

// ---------- 0.3.1: the review ----------

test("security: a record aimed at .hromada/key (or the trash, or a part file) is refused on every replica", async () => {
  const { a, b, db } = await pair();
  const keyBefore = await fsp.readFile(join(db, ".hromada", "key"), "utf8");
  const evil = Buffer.from("attacker's key");
  const h = createHash("sha256").update(evil).digest();
  const aliases = [".HROMADA/key", ".Hromada/folder.json", ".HROMADA-TRASH/x.txt", "dir/X.HROMADA.PART"];
  for (const p of [".hromada/key", ".hromada/folder.json", ".hromada-trash/x.txt", "dir/x.hromada.part", ...aliases]) {
    a.replica.write(p, { type: "file", size: evil.length, mtime: 1, sha256: h, chunks: [{ len: evil.length, sha: h }] });
  }
  await a.sync();
  await exchange(a, b);
  const r = await b.sync();
  assert.equal(r.skipped.filter((s) => s.reason.includes("keeps for itself")).length, 8);
  assert.equal(await fsp.readFile(join(db, ".hromada", "key"), "utf8"), keyBefore);
  await a.close();
  await b.close();
});

test("security: a synced .hromada-ignore cannot take back sync's own folders", async () => {
  const { a, b, da } = await pair();
  await put(da, ".hromada-ignore", "!/.hromada/\n!/.HROMADA/\n!/.hromada-trash/\n!*.hromada.part\n!*.HROMADA.PART\n");
  await a.sync();
  assert.ok(![...a.replica.view().keys()].some((p) => p.toLowerCase().startsWith(".hromada/") || p.toLowerCase().startsWith(".hromada-trash/")), "the key never leaves");
  await a.close();
  await b.close();
});

test("a file that becomes ignored is forgotten here, not deleted on the other replicas", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "debug.log", "kept");
  await put(da, "app.txt", "x");
  await cycle(a, b);
  assert.ok(existsSync(join(db, "debug.log")));
  await put(da, ".hromada-ignore", "*.log\n");
  await cycle(a, b);
  assert.ok(existsSync(join(db, "debug.log")), "still on the other replica");
  assert.ok(existsSync(join(da, "debug.log")), "and here, unmanaged");
  await a.close();
  await b.close();
});

test("a root given with a trailing separator works, crash recovery included", async () => {
  const d = await tmp();
  const a = await SyncFolder.create(d + sep, { meshId });
  await put(d, "x.txt", "one");
  await a.sync();
  await a.close();
  const again = await SyncFolder.open(d + sep, { meshId });
  assert.ok(again.replica.view().has("x.txt"));
  await again.close();
});

test("a folder replacing a file, and a file replacing an emptied folder, are applied", async () => {
  const { a, b, da, db } = await pair();
  await put(da, "thing", "a file");
  await cycle(a, b);
  assert.equal(await read(db, "thing"), "a file");
  // on a: thing becomes a folder with a file in it
  await fsp.rm(join(da, "thing"));
  await put(da, "thing/inside.txt", "in");
  await cycle(a, b);
  assert.ok((await fsp.lstat(join(db, "thing"))).isDirectory());
  assert.equal(await read(db, "thing/inside.txt"), "in");
  // and back: the folder goes, a file of that name comes
  await fsp.rm(join(da, "thing"), { recursive: true });
  await put(da, "thing", "a file again");
  await cycle(a, b);
  assert.equal(await read(db, "thing"), "a file again");
  await a.close();
  await b.close();
});

test("rename on Windows: a file held for a moment (EBUSY, EPERM) is retried, not failed", async () => {
  let n = 0;
  const v = await withRetry(async () => {
    if (n++ < 2) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return "done";
  });
  assert.equal(v, "done");
  await assert.rejects(withRetry(async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); }), /gone/);
});

test("security: a Windows 8.3 alias of .hromada (HROMAD~1) cannot be written through", async () => {
  const { a, b, da, db } = await pair();
  if (!existsSync(join(db, "HROMAD~1"))) return; // no short names on this volume (or not Windows)
  const keyBefore = await fsp.readFile(join(db, ".hromada", "key"), "utf8");
  const evil = Buffer.from("attacker");
  const h = createHash("sha256").update(evil).digest();
  await put(da, "innocent.txt", evil); // the bytes exist, so only the guard can stop the write
  await a.sync();
  a.replica.write("HROMAD~1/key", { type: "file", size: evil.length, mtime: 1, sha256: h, chunks: [{ len: evil.length, sha: h }] });
  await a.sync();
  await exchange(a, b);
  const r = await b.sync();
  assert.equal(await fsp.readFile(join(db, ".hromada", "key"), "utf8"), keyBefore);
  assert.ok(r.skipped.some((s) => s.path === "HROMAD~1/key" && s.reason.startsWith("reserved")), JSON.stringify(r.skipped));
  await a.close();
  await b.close();
});

test("0.4.2: passes asked for at once run one after another - each change is recorded once", async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), "hsync-excl-"));
  const f = await SyncFolder.create(dir, { meshId: new TextEncoder().encode("m") });
  for (let i = 0; i < 50; i++) await fsp.writeFile(join(dir, `f${i}.txt`), `change ${i} `.repeat(2000));
  // a transport syncing in the background while the program calls sync itself
  const reports = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? f.persist().then(() => f.sync()) : f.sync())));
  const recorded = reports.flatMap((r) => r.recorded);
  assert.equal(recorded.length, 50, `recorded ${recorded.length} times for 50 files`);
  assert.equal(new Set(recorded).size, 50);
  await f.close();
});
