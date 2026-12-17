// 0.6.5: what a review found by breaking things: a file the scan has not seen, names in another Unicode form, a damaged
// record log, a file held by another program, rights past their time, names that differ only in case.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder, type FolderOptions } from "../src/disk/folder.js";
import { Ignore } from "../src/disk/ignore.js";
import { nodeFs, type DiskFs } from "../src/disk/fs.js";
import { watchFolder } from "../src/disk/watch.js";
import { SyncError } from "../src/replica.js";
import { linkFolder, type MeshLike } from "../src/net/transport.js";

const meshId = new TextEncoder().encode("fixes-065");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-065-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) => {
  for (const t0 = Date.now(); !(await ok()); await sleep(25)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
};
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8");
const sha = (t: string) => new Uint8Array(createHash("sha256").update(t).digest());
const content = (t: string) => ({ type: "file" as const, size: t.length, mtime: 1, sha256: sha(t), chunks: [{ len: t.length, sha: sha(t) }] });
const give = async (from: SyncFolder, to: SyncFolder) => {
  await from.persist();
  return to.receive(from.replica.records(), from.replica.stubs());
};
async function pair(o: { a?: Partial<FolderOptions>; b?: Partial<FolderOptions> } = {}) {
  const da = await tmp();
  const db = await tmp();
  const a = await SyncFolder.create(da, { meshId, ...o.a });
  const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, ...o.b });
  a.useFetch((s) => b.localChunk(s));
  b.useFetch((s) => a.localChunk(s));
  a.replica.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  await give(a, b);
  return { a, b, da, db };
}
const busy = (code = "EBUSY") => Object.assign(new Error("held by another program"), { code });
/** A DiskFs where the paths `held` names cannot be opened, as with a file another program holds. */
function holding(held: Set<string>): DiskFs {
  const is = (p: string) => [...held].some((h) => p.endsWith(h));
  return {
    ...nodeFs,
    readFile: async (p) => (is(p) ? Promise.reject(busy()) : nodeFs.readFile(p)),
    openRead: async (p) => (is(p) ? Promise.reject(busy()) : nodeFs.openRead(p)),
    readdir: async (p) => (is(p) ? Promise.reject(busy("EACCES")) : nodeFs.readdir(p)),
  };
}

test("0.6.5 disk: a file made while the chunks come is not written over; both versions live on", async () => {
  const { a, b, da, db } = await pair();
  await fsp.writeFile(join(da, "report.md"), "from a");
  await a.sync();
  await give(a, b);
  b.useFetch(async (s) => {
    await fsp.writeFile(join(db, "report.md"), "my own work");
    return a.localChunk(s);
  });
  const r = await b.sync();
  assert.equal(await read(db, "report.md"), "my own work");
  assert.match(r.skipped.find((s) => s.path === "report.md")!.reason, /not scanned yet/);
  b.useFetch((s) => a.localChunk(s));
  await b.sync();
  const all = await Promise.all((await fsp.readdir(db)).filter((n) => n.endsWith(".md")).map((n) => read(db, n)));
  assert.deepEqual(all.sort(), ["from a", "my own work"], "a conflict copy, nothing lost");
});

test("0.6.5 disk: a pass without a scan does not write over a file no scan has seen, nor ask for its bytes", async () => {
  const { a, b, da, db } = await pair();
  await fsp.writeFile(join(da, "report.md"), "from a");
  await a.sync();
  await give(a, b);
  await fsp.writeFile(join(db, "report.md"), "my own work");
  let asked = 0;
  b.useFetch(async (s) => {
    asked++;
    return a.localChunk(s);
  });
  await b.sync({ paths: [] });
  assert.equal(await read(db, "report.md"), "my own work");
  assert.equal(asked, 0);
});

test("0.6.5 disk: a name in another Unicode form is edited, moved to the trash and served under its own name", async () => {
  const { a, b, da, db } = await pair();
  const dir = "Мої нотатки".normalize("NFD");
  const file = "файл й.txt".normalize("NFD");
  const p = `${dir}/${file}`.normalize("NFC");
  await fsp.mkdir(join(da, dir));
  await fsp.writeFile(join(da, dir, file), "one");
  assert.deepEqual((await a.sync()).recorded, [dir.normalize("NFC"), p]);
  await give(a, b);
  assert.deepEqual((await b.sync()).skipped, [], "its bytes are found for the peer");
  assert.equal(await read(db, p), "one");
  // an edit a watcher reports: a change, not a delete
  await fsp.writeFile(join(da, dir, file), "two!");
  assert.deepEqual((await a.sync({ paths: [`${dir}/${file}`] })).recorded, [p]);
  assert.ok(a.replica.view().has(p));
  await give(a, b);
  await b.sync();
  assert.equal(await read(db, p), "two!");
  // an edit, a new file and a delete coming back are written where the name really is: no second folder beside it
  await fsp.writeFile(join(db, p), "three");
  await fsp.writeFile(join(db, dir.normalize("NFC"), "new.txt"), "new");
  await b.sync();
  await give(b, a);
  assert.deepEqual((await a.sync()).skipped, []);
  assert.equal((await fsp.readdir(da)).filter((n) => n.normalize("NFC") === dir.normalize("NFC")).length, 1);
  assert.deepEqual((await fsp.readdir(join(da, dir))).map((n) => n.normalize("NFC")).sort(), ["new.txt", "файл й.txt"].sort());
  assert.equal(await read(da, `${dir}/${file}`), "three");
  assert.deepEqual((await a.sync()).recorded, []);
  await fsp.rm(join(db, p));
  await b.sync();
  await give(b, a);
  assert.deepEqual((await a.sync()).trashed, [p]);
  assert.deepEqual(await fsp.readdir(join(da, dir)), ["new.txt"]);
  // and after a restart the name is still known
  await fsp.writeFile(join(da, dir, file), "four");
  await a.sync();
  await a.close();
  const again = await SyncFolder.open(da, { meshId });
  assert.equal(Buffer.from((await again.localChunk(sha("four")))!).toString(), "four");
  await again.close();
});

for (const how of ["damaged in the middle", "missing"] as const)
  test(`0.6.5 disk: a record log ${how} never sends files to the trash`, async () => {
    const { a, da } = await pair();
    for (let i = 0; i < 5; i++) {
      await fsp.writeFile(join(da, `f${i}.txt`), `text ${i}`);
      await a.sync();
    }
    await a.close();
    const log = join(da, ".hromada", "records.log");
    if (how === "missing") await fsp.rm(log);
    else {
      const b = await fsp.readFile(log);
      b[Math.floor(b.length / 3)]! ^= 1;
      await fsp.writeFile(log, b);
    }
    const again = await SyncFolder.open(da, { meshId });
    const r = await again.sync();
    assert.deepEqual(r.trashed, []);
    assert.match(r.skipped[0]!.reason, /record log was damaged or missing/);
    for (let i = 0; i < 5; i++) assert.equal(await read(da, `f${i}.txt`), `text ${i}`);
    assert.deepEqual([...again.replica.view().keys()].sort(), ["f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt"]);
    assert.deepEqual((await again.sync()).skipped, [], "said once");
    await again.close();
    const third = await SyncFolder.open(da, { meshId });
    assert.deepEqual(await third.sync(), { recorded: [], applied: [], trashed: [], skipped: [] });
    await third.close();
  });

test("0.6.5 disk: a damaged log keeps every whole record, and the file as it was", async () => {
  const { a, da } = await pair();
  for (let i = 0; i < 5; i++) {
    await fsp.writeFile(join(da, `f${i}.txt`), `text ${i}`);
    await a.sync();
  }
  const held = a.replica.records().length;
  await a.close();
  const log = join(da, ".hromada", "records.log");
  const b = await fsp.readFile(log);
  b.writeUInt32LE(0xffffff, 0); // the first frame's length: the next one has to be looked for
  await fsp.writeFile(log, b);
  const again = await SyncFolder.open(da, { meshId });
  assert.equal(again.replica.records().length, held - 1);
  assert.deepEqual(await fsp.readFile(`${log}.damaged`), b);
  await again.close();
});

test("0.6.5 disk: a file or folder that cannot be read now is left as it was; the rest is synced", async () => {
  const held = new Set<string>();
  const { a, da } = await pair({ a: { fs: holding(held) } });
  await fsp.mkdir(join(da, "closed"));
  for (const p of ["a.txt", "db.sqlite", "closed/in.txt"]) await fsp.writeFile(join(da, p), p);
  await a.sync();
  held.add("db.sqlite");
  held.add("closed");
  for (const p of ["a.txt", "db.sqlite"]) await fsp.writeFile(join(da, p), `${p} changed`);
  for (const o of [{}, { paths: ["a.txt", "db.sqlite", "closed"] }]) {
    const r = await a.sync(o);
    assert.deepEqual(r.skipped.map((s) => [s.path, s.retry]).sort(), [["closed", true], ["db.sqlite", true]]);
    assert.ok(a.replica.view().has("closed/in.txt") && a.replica.view().has("db.sqlite"), "never taken for a delete");
  }
  assert.equal(a.replica.view().get("a.txt")!.size, "a.txt changed".length);
  held.clear();
  assert.deepEqual((await a.sync()).recorded, ["db.sqlite"]);
});

test("0.6.5 disk: rules that cannot be read stop the pass: what they ignore is never recorded", async () => {
  const held = new Set<string>();
  const { a, da } = await pair({ a: { fs: holding(held) } });
  await fsp.writeFile(join(da, ".hromada-ignore"), ".env\n");
  await fsp.writeFile(join(da, ".env"), "SECRET");
  await a.sync();
  held.add(".hromada-ignore");
  await assert.rejects(a.sync(), { code: "EBUSY" });
  await assert.rejects(a.sync({ paths: [".env"] }), { code: "EBUSY" });
  held.clear();
  await a.sync();
  assert.deepEqual([...a.replica.view().keys()], [".hromada-ignore"]);
});

test("0.6.5 watch: what could not be read, and a batch that failed, are tried again without an event", async () => {
  const held = new Set<string>(["db.sqlite"]);
  const { a, da } = await pair({ a: { fs: holding(held) } });
  let fire: (t: string, n: string) => void = () => {};
  const watch = ((_r: string, _o: unknown, l: typeof fire) => {
    fire = l;
    return Object.assign(new EventEmitter(), { close() {} });
  }) as unknown as typeof import("node:fs").watch;
  const errors: string[] = [];
  let fail = true;
  const w = watchFolder(a, {
    debounceMs: 50,
    watch,
    onError: (e) => errors.push(e.message),
    onChange: async (paths) => {
      if (fail) {
        fail = false;
        throw new Error("the network is gone");
      }
      return a.sync(paths ? { paths } : {});
    },
  });
  await fsp.writeFile(join(da, "note.txt"), "n");
  await fsp.writeFile(join(da, "db.sqlite"), "d");
  fire("change", "note.txt");
  fire("change", "db.sqlite");
  await until("the failed batch run again", () => a.replica.view().has("note.txt"));
  assert.deepEqual(errors, ["the network is gone"]);
  assert.ok(!a.replica.view().has("db.sqlite"));
  held.clear();
  await until("the file that was held", () => a.replica.view().has("db.sqlite"));
  await w.close();
});

test("0.6.5 watch: a pass the folder paused is not tried over and over, and its paths are not forgotten", async () => {
  const { a } = await pair();
  let fire: (t: string, n: string) => void = () => {};
  const watch = ((_r: string, _o: unknown, l: typeof fire) => {
    fire = l;
    return Object.assign(new EventEmitter(), { close() {} });
  }) as unknown as typeof import("node:fs").watch;
  const batches: (string[] | undefined)[] = [];
  const w = watchFolder(a, {
    debounceMs: 30,
    watch,
    onChange: async (p) => {
      batches.push(p);
      if (batches.length === 1) throw new SyncError("mass_change");
    },
  });
  fire("change", "x.txt");
  await sleep(400);
  assert.equal(batches.length, 1);
  fire("change", "y.txt");
  await until("the next batch", () => batches.length === 2);
  assert.deepEqual(batches[1]!.sort(), ["x.txt", "y.txt"]);
  await w.close();
});

test("0.6.5 rights: an owner's pass revokes a writer whose until has passed; what it wrote before stays", async () => {
  const { a, b, da, db } = await pair();
  await fsp.writeFile(join(db, "in-time.txt"), "1");
  await b.sync();
  await give(b, a);
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write, Date.now() + 100);
  assert.equal((await a.sync()).expired, undefined);
  await sleep(150);
  assert.deepEqual((await a.sync()).expired, [b.replica.principal]);
  await fsp.writeFile(join(db, "late.txt"), "2");
  await b.sync();
  await give(b, a);
  await a.sync();
  assert.deepEqual((await fsp.readdir(da)).filter((n) => n.endsWith(".txt")), ["in-time.txt"]);
  assert.equal((await a.sync()).expired, undefined, "once");
});

test("0.6.5 windows: an edit or a full pass does not take the executable bit from a script", async () => {
  const { a, b, db } = await pair({ b: { platform: "win32" } });
  const text = "#!/bin/sh\n";
  a.replica.write("run.sh", { ...content(text), exec: true });
  b.useFetch(async () => Buffer.from(text));
  await give(a, b);
  await b.sync();
  assert.deepEqual((await b.sync({ full: true })).recorded, []);
  await fsp.writeFile(join(db, "run.sh"), "#!/bin/sh\necho\n");
  assert.deepEqual((await b.sync()).recorded, ["run.sh"]);
  assert.equal(b.replica.view().get("run.sh")!.exec, true);
});

test("0.6.5 disk: folders that differ only in case are not mixed on a disk that ignores case", async (t) => {
  const { a, b, db } = await pair();
  await fsp.writeFile(join(db, "Probe"), "");
  const ignoresCase = await fsp.lstat(join(db, "probe")).then(() => true, () => false);
  await fsp.rm(join(db, "Probe"));
  if (!ignoresCase) return t.skip("this disk tells case apart");
  for (const [d, f] of [["Docs", "x"], ["docs", "y"]] as const) {
    a.replica.write(d, { type: "dir", mtime: 1 });
    a.replica.write(`${d}/${f}.txt`, content(f));
  }
  b.useFetch(async (s) => Buffer.from(Buffer.from(s).equals(Buffer.from(sha("x"))) ? "x" : "y"));
  await give(a, b);
  const before = [...b.replica.view().keys()].sort();
  for (let i = 0; i < 2; i++) assert.deepEqual((await b.sync()).recorded, []);
  assert.deepEqual([...b.replica.view().keys()].sort(), before, "nothing moved from one folder to the other");
  assert.deepEqual(await fsp.readdir(join(db, "Docs")), ["x.txt"]);
});

test("0.6.5 disk: nothing is made outside the folder through a link", async (t) => {
  const { a, b, db } = await pair();
  const out = await tmp();
  try {
    await fsp.symlink(out, join(db, "link"), "junction");
  } catch {
    return t.skip("no right to make links here");
  }
  a.replica.write("link/new/deep/f.txt", content("x"));
  b.useFetch(async () => Buffer.from("x"));
  await give(a, b);
  await b.sync();
  assert.deepEqual(await fsp.readdir(out), []);
});

test("0.6.5 disk: a compacted log stays compacted after the next pass", async () => {
  const { a, da } = await pair();
  for (let i = 0; i < 40; i++) {
    await fsp.writeFile(join(da, "n.txt"), "v".repeat(i + 1));
    await a.sync();
  }
  const { before, after } = await a.compact();
  await fsp.writeFile(join(da, "m.txt"), "m");
  await a.sync();
  const size = (await fsp.stat(join(da, ".hromada", "records.log"))).size;
  assert.ok(size < after + 2000 && size < before, `${before} -> ${after}, then ${size}`);
  await a.close();
  const again = await SyncFolder.open(da, { meshId });
  assert.deepEqual((await again.sync()).recorded, []);
  await again.close();
});

test("0.6.5 ignore: a row of **/ means one, and takes no time", () => {
  const ig = new Ignore(`a/${"**/".repeat(12)}zz\n`);
  const t0 = performance.now();
  assert.equal(ig.ignored(`a/${"b/".repeat(30)}y`, false), false);
  assert.ok(performance.now() - t0 < 200);
  assert.ok(ig.ignored("a/zz", false) && ig.ignored("a/b/c/zz", false));
});

test("0.6.5 link: a pass longer than `every` never lines up others", async () => {
  const { a } = await pair();
  const alone = { id: "fixes-065", dev: "a", name: "a", members: () => [], serve() {}, call: async () => ({}) } as unknown as MeshLike;
  let passes = 0;
  const real = a.sync.bind(a);
  a.sync = async (o) => {
    passes++;
    await sleep(100);
    return real(o);
  };
  const l = linkFolder(a, alone, { every: 10, pollMs: 10 });
  await until("a few passes", () => passes >= 4);
  await l.close();
  const then = passes;
  await sleep(400);
  assert.ok(passes - then <= 2, `${passes - then} passes after close`);
});
