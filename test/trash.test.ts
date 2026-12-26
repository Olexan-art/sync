// 0.7: the trash is cleaned after its time - and nothing else is ever deleted.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncFolder } from "../src/disk/folder.js";
import { nodeFs } from "../src/disk/fs.js";
import { SteadyClock, tooOld, type TrashItem } from "../src/disk/trash.js";
import { linkFolder, type MeshLike } from "../src/net/transport.js";

const meshId = new TextEncoder().encode("trash-07");
const DAY = 86_400_000;
const NOW = Date.now();
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-trash-"));
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
/** A file's own time is long ago (a photo from last year), unless a test says otherwise. */
const LONG_AGO = new Date(NOW - 300 * DAY);

/** A synced folder with these items in its trash (days ago; `at`: where the list says the file is), opened. */
async function folder(items: { path: string; ago: number; at?: string; file?: boolean; time?: unknown; old?: number; mtime?: Date }[], o: { trashKeepMs?: number; stateDir?: string } = {}) {
  const dir = await tmp();
  const f = await SyncFolder.create(dir, { meshId, ...o });
  await f.close();
  const list = [];
  for (const it of items) {
    const time = NOW - it.ago * DAY;
    const trash = it.at ?? `.hromada-trash/${day(time)}/${it.path}`;
    if (it.file !== false && it.at === undefined) {
      await fsp.mkdir(join(dir, trash, ".."), { recursive: true });
      await fsp.writeFile(join(dir, trash), it.path);
      await fsp.utimes(join(dir, trash), it.mtime ?? LONG_AGO, it.mtime ?? LONG_AGO);
    }
    list.push({ trash, path: it.path, chunks: [], time: "time" in it ? it.time : time, ...(it.old !== undefined ? { old: it.old } : {}) });
  }
  await fsp.writeFile(join(o.stateDir ?? join(dir, ".hromada"), "trash.json"), JSON.stringify(list));
  return { dir, list, open: () => SyncFolder.open(dir, { meshId, ...o }) };
}
const has = (d: string, t: { trash: string }) => existsSync(join(d, t.trash));
/** The program is opened, makes one pass and closes. */
async function run(w: { open(): Promise<SyncFolder> }): Promise<string[]> {
  const f = await w.open();
  await f.sync();
  const left = f.trashed().map((t) => t.path);
  await f.close();
  return left;
}
/** The clock says `ms` more, for as long as `fn` runs. */
async function later<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

test("0.7 trash: what is older than 30 days goes with ordinary passes, at the second look a day later; the rest stays", async () => {
  const w = await folder([{ path: "old.txt", ago: 31 }, { path: "deep/er/old.md", ago: 200 }, { path: "young.txt", ago: 29 }, { path: "deep/young.md", ago: 1 }]);
  assert.equal((await run(w)).length, 4, "the first look only notes what is old");
  assert.equal((await run(w)).length, 4, "and a look soon after it deletes nothing");
  assert.deepEqual((await later(1.01 * DAY, () => run(w))).sort(), ["deep/young.md", "young.txt"].sort());
  const [old, deep, young, deepYoung] = w.list as { trash: string }[];
  assert.ok(!has(w.dir, old!) && !has(w.dir, deep!), "their files are gone");
  assert.ok(has(w.dir, young!) && has(w.dir, deepYoung!), "the young ones are there");
  assert.deepEqual((await fsp.readdir(join(w.dir, ".hromada-trash"))).sort(), [day(NOW - DAY), day(NOW - 29 * DAY)].sort(), "no empty folders are left");
});

test("0.7 trash: trashKeepMs sets the time; Infinity keeps everything", async () => {
  const items = [{ path: "a", ago: 3 }, { path: "b", ago: 1000 / 24 / 60 / 60 }];
  const short = await folder(items, { trashKeepMs: 2 * DAY });
  await run(short);
  assert.deepEqual(await later(1.01 * DAY, () => run(short)), ["b"]);
  const never = await folder([{ path: "a", ago: 90, old: NOW - 50 * DAY }], { trashKeepMs: Number.POSITIVE_INFINITY });
  assert.deepEqual(await later(100 * DAY, () => run(never)), ["a"]);
});

test("0.7 trash: a list that names anything outside the trash deletes nothing there", async () => {
  const outside = await tmp();
  await fsp.writeFile(join(outside, "precious.txt"), "1");
  const rel = `../${outside.split(/[\\/]/).pop()}/precious.txt`;
  const old = NOW - 100 * DAY;
  const names = ["mine.txt", "./mine.txt", rel, `.hromada-trash/2026-01-01/../../mine.txt`, `.hromada-trash/../mine.txt`, `.hromada-trash/2026-01-01/../../${rel}`, ".hromada/key", ".hromada-trash", ".hromada-trash/2026-01-01", ".hromada-trash//mine.txt", ".hromada-trash/2026-01-01/", "", "/", join(outside, "precious.txt"), ".hromada-trash\\2026-01-01\\..\\..\\mine.txt", ".hromada-trash/2026-01-01/..\\..\\mine.txt", ".hromada-trash/2026-01-01/x\0y", ".hromada-trash/2026-01-01/dir"];
  const w = await folder(names.map((at) => ({ path: "x", ago: 100, at, old })));
  await fsp.writeFile(join(w.dir, "mine.txt"), "mine");
  await fsp.mkdir(join(w.dir, ".hromada-trash", "2026-01-01", "dir", "in"), { recursive: true });
  await fsp.writeFile(join(w.dir, ".hromada-trash", "2026-01-01", "dir", "in", "unlisted.txt"), "never listed");
  await run(w);
  await later(5 * DAY, () => run(w));
  const f = await w.open();
  await f.pruneTrash({ maxAgeMs: -1 });
  await f.close();
  assert.equal(await fsp.readFile(join(outside, "precious.txt"), "utf8"), "1");
  assert.equal(await fsp.readFile(join(w.dir, "mine.txt"), "utf8"), "mine");
  assert.ok(existsSync(join(w.dir, ".hromada", "key")));
  assert.ok(existsSync(join(w.dir, ".hromada-trash", "2026-01-01", "dir", "in", "unlisted.txt")), "nor what the list does not name");
  // a list that is no list
  for (const bad of ["{}", "null", "[null, 1, {}, {\"trash\":5}]", "[{", '[{"trash":".hromada-trash/a/b","path":"b"}]']) {
    await fsp.writeFile(join(w.dir, ".hromada", "trash.json"), bad);
    await run(w);
  }
});

test("0.7 trash: a link or a junction in the trash is not followed, nor deleted", async () => {
  const outside = await tmp();
  await fsp.mkdir(join(outside, "sub"));
  await fsp.writeFile(join(outside, "sub", "precious.txt"), "1");
  await fsp.writeFile(join(outside, "precious.txt"), "1");
  const old = NOW - 100 * DAY;
  const w = await folder([{ path: "p", ago: 100, at: ".hromada-trash/linked/precious.txt", old }, { path: "q", ago: 100, at: ".hromada-trash/day/sub/precious.txt", old }, { path: "r", ago: 100, at: ".hromada-trash/day/link", old }]);
  await fsp.mkdir(join(w.dir, ".hromada-trash", "day"), { recursive: true });
  await fsp.symlink(outside, join(w.dir, ".hromada-trash", "linked"), "junction");
  await fsp.symlink(join(outside, "sub"), join(w.dir, ".hromada-trash", "day", "sub"), "junction");
  await fsp.symlink(outside, join(w.dir, ".hromada-trash", "day", "link"), "junction");
  assert.equal((await later(3 * DAY, () => run(w))).length, 3);
  assert.equal(await fsp.readFile(join(outside, "precious.txt"), "utf8"), "1");
  assert.equal(await fsp.readFile(join(outside, "sub", "precious.txt"), "utf8"), "1");
  // the whole trash folder is a link
  const x = await folder([{ path: "p", ago: 100, at: ".hromada-trash/sub/precious.txt", old }]);
  await fsp.symlink(outside, join(x.dir, ".hromada-trash"), "junction");
  await later(3 * DAY, () => run(x));
  assert.equal(await fsp.readFile(join(outside, "sub", "precious.txt"), "utf8"), "1");
});

test("0.7 trash: a clock that is wrong deletes nothing", async () => {
  // set back: everything looks younger
  const w = await folder([{ path: "a", ago: 40 }, { path: "b", ago: 5 }]);
  await later(-60 * DAY, () => run(w));
  await later(-58 * DAY, () => run(w));
  assert.ok(w.list.every((t) => has(w.dir, t)));
  // years ahead for a moment, then right again: what it noted as old is not
  await later(3000 * DAY, () => run(w));
  assert.deepEqual((await run(w)).sort(), ["a", "b"]);
  assert.deepEqual(await later(1.5 * DAY, () => run(w)), ["b"], "the one that really is old goes");
  // set ahead while the program runs: nothing is older for it
  const v = await folder([{ path: "c", ago: 20 }]);
  const f = await v.open();
  await f.sync();
  await later(100 * DAY, async () => {
    (f as unknown as { tidied: number }).tidied = Number.NEGATIVE_INFINITY;
    await f.sync();
    (f as unknown as { tidied: number }).tidied = Number.NEGATIVE_INFINITY;
    await f.tidy();
  });
  assert.equal((f.trashed()[0] as TrashItem).old, undefined);
  await f.close();
  assert.ok(has(v.dir, v.list[0]!));
  // no time at all, a time that is no number, one from before sync existed
  const x = await folder([{ path: "d", ago: 1, time: 0 }, { path: "e", ago: 1, time: null }, { path: "f", ago: 1, time: "x" }, { path: "g", ago: 1, time: undefined }]);
  await run(x);
  assert.equal((await later(3 * DAY, () => run(x))).length, 4);
  await later(31 * DAY, () => run(x));
  assert.equal((await later(33 * DAY, () => run(x))).length, 0, "they are counted from when they were first looked at");
});

test("0.7 trash: a file put in the trash before the clock was set from the network is as old as it has been there", async () => {
  const dir = await tmp();
  const f = await SyncFolder.create(dir, { meshId });
  const real = Date.now;
  Date.now = () => real() - 60 * DAY; // the clock of a small computer with no battery
  (f as unknown as { clock: SteadyClock }).clock = new SteadyClock(() => Date.now());
  try {
    await fsp.writeFile(join(dir, "x.txt"), "1");
    await f.sync();
    const item = { trash: `.hromada-trash/${day(Date.now())}/x.txt`, path: "x.txt", chunks: [], time: Date.now() };
    await fsp.mkdir(join(dir, ".hromada-trash", day(Date.now())), { recursive: true });
    await fsp.rename(join(dir, "x.txt"), join(dir, item.trash));
    await fsp.utimes(join(dir, item.trash), LONG_AGO, LONG_AGO);
    (f as unknown as { bin(t: TrashItem): void }).bin(item as TrashItem);
    Date.now = real; // set right
    await f.sync();
    await f.close();
    for (const days of [0, 2, 29]) {
      await later(days * DAY, async () => {
        const g = await SyncFolder.open(dir, { meshId });
        await g.sync();
        await g.close();
      });
      assert.ok(existsSync(join(dir, item.trash)), `after ${days} days`);
    }
  } finally {
    Date.now = real;
  }
});

test("0.7 trash: two items naming one file, and one written to in the trash, are as young as the younger", async () => {
  const old = NOW - 3 * DAY;
  const w = await folder([{ path: "same", ago: 5 }, { path: "same", ago: 90, at: `.hromada-trash/${day(NOW - 5 * DAY)}/same`, old }, { path: "used", ago: 90, mtime: new Date(NOW - 2 * DAY), old }, { path: "taken-out", ago: 90, file: false, old }]);
  await later(1.5 * DAY, () => run(w));
  assert.ok(has(w.dir, w.list[0]!) && has(w.dir, w.list[2]!));
  const f = await w.open();
  assert.deepEqual(f.trashed().map((t) => t.path).sort(), ["same", "same", "used"], "one that is not there any more is forgotten");
  await f.close();
});

test("0.7 trash: a file that cannot be deleted now stays listed, and a cleaning never fails a pass", async () => {
  const w = await folder([{ path: "held", ago: 90, old: NOW - 3 * DAY }, { path: "free", ago: 90, old: NOW - 3 * DAY }]);
  const f = await w.open();
  (f as unknown as { fs: typeof nodeFs }).fs = { ...nodeFs, rm: async (p) => (p.endsWith("held") ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : nodeFs.rm(p)) };
  await fsp.writeFile(join(w.dir, "new.txt"), "1");
  assert.deepEqual((await f.sync()).recorded, ["new.txt"]);
  assert.deepEqual(f.trashed().map((t) => t.path), ["held"]);
  await f.close();
});

test("0.7 trash: a link cleans it between passes too", async () => {
  const w = await folder([{ path: "old", ago: 90, old: NOW - 3 * DAY }]);
  const f = await w.open();
  const alone = { id: "trash-07", dev: "a", name: "a", members: () => [], serve() {}, call: async () => ({}) } as unknown as MeshLike;
  const l = linkFolder(f, alone, { pollMs: 20 });
  for (let n = 0; n < 200 && has(w.dir, w.list[0]!); n++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(!has(w.dir, w.list[0]!));
  await l.close();
});

test("0.7 trash: random items, clocks and restarts - nothing goes before its 30 days, everything goes after", () => {
  // the rule alone, by a simulated clock: looks at random times, the clock now and then wrong at one of them
  let seed = 11;
  const rnd = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  for (let w = 0; w < 3000; w++) {
    const born = Date.UTC(2026, 5, 1) + rnd() * 100 * DAY;
    const t: TrashItem = { trash: "x", path: "x", chunks: [], time: born };
    let real = born;
    let gone: number | undefined;
    let wrong = false;
    while (real < born + 60 * DAY && gone === undefined) {
      real += rnd() * 2 * DAY;
      let clock = real;
      wrong = !wrong && rnd() < 0.1; // one look with a wrong clock, the next with the right one
      if (wrong) clock = real + (rnd() - 0.3) * 4000 * DAY;
      if (tooOld(t, born - DAY, clock, 30 * DAY)) gone = real;
    }
    assert.ok(gone !== undefined && gone - born > 30 * DAY, `world ${w}: ${gone === undefined ? "never" : (gone - born) / DAY}`);
  }
});
