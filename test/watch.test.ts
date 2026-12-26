// 0.6: the watcher - it says which paths changed; the pass is sync({ paths }).
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { narrow, watchFolder } from "../src/disk/watch.js";
import { linkFolder } from "../src/net/transport.js";

const meshId = new TextEncoder().encode("watch");
const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-watch-"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await sleep(50);
  }
};

/** A stand-in for fs.watch: the test fires events and errors by hand. */
function fakeWatch(o: { throwOnStart?: string } = {}) {
  const ctl: { listener?: (t: string, n: string | null) => void; w?: EventEmitter & { close(): void } } = {};
  const watch = ((_root: string, _opts: unknown, listener: (t: string, n: string | null) => void) => {
    if (o.throwOnStart) throw Object.assign(new Error("no watches left"), { code: o.throwOnStart });
    ctl.listener = listener;
    ctl.w = Object.assign(new EventEmitter(), { close() {} });
    return ctl.w;
  }) as unknown as typeof import("node:fs").watch;
  return { watch, ctl };
}

test("0.6 watch: a new file in new folders is recorded without asking", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await f.sync();
  const w = watchFolder(f, { debounceMs: 200 });
  assert.equal(w.watching, true);
  await fsp.mkdir(join(d, "notes", "2026"), { recursive: true });
  await fsp.writeFile(join(d, "notes", "2026", "a.md"), "a");
  await until("the note recorded", () => f.replica.view().has("notes/2026/a.md"));
  assert.ok(f.replica.view().has("notes/2026"));
  await w.close();
  assert.deepEqual((await f.sync()).recorded, [], "nothing left for a full scan");
  await f.close();
});

test("0.7.2 watch: a change the system did not report yet at the start is found by one full scan soon after", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await f.sync();
  const batches: (string[] | undefined)[] = [];
  const { watch } = fakeWatch(); // reports nothing, as macOS in its first moment
  const w = watchFolder(f, { debounceMs: 50, settleMs: 200, watch, onChange: (p) => (batches.push(p), f.sync(p ? { paths: p } : {})) });
  await fsp.writeFile(join(d, "early.md"), "e");
  await until("the early file recorded", () => f.replica.view().has("early.md"));
  await sleep(500);
  assert.deepEqual(batches, [undefined], "one full scan, and no more of them");
  await w.close();
  await f.close();
});

test("0.7.2 watch: closed before that scan, or broken before it: it does not come", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  let passes = 0;
  const early = watchFolder(f, { debounceMs: 20, settleMs: 100, watch: fakeWatch().watch, onChange: async () => void passes++ });
  await early.close();
  // closed between the scan's turn and its pass
  const between = watchFolder(f, { debounceMs: 300, settleMs: 20, watch: fakeWatch().watch, onChange: async () => void passes++ });
  await sleep(100);
  await between.close();
  await f.close();
  await sleep(500);
  assert.equal(passes, 0);
  const g = await SyncFolder.create(await tmp(), { meshId });
  const { watch, ctl } = fakeWatch();
  const broken = watchFolder(g, { debounceMs: 20, settleMs: 200, fallbackMs: 60_000, watch, onError: () => {}, onChange: async () => void passes++ });
  ctl.w!.emit("error", new Error("gone"));
  await sleep(500);
  assert.equal(passes, 1, "the scan of the fallback only");
  await broken.close();
  await g.close();
});

test("0.7.2 watch: another watcher starting or stopping is followed by one scan of this folder", async () => {
  const f = await SyncFolder.create(await tmp(), { meshId });
  const g = await SyncFolder.create(await tmp(), { meshId });
  let passes = 0;
  const one = watchFolder(f, { debounceMs: 20, settleMs: 150, watch: fakeWatch().watch, onChange: async (p) => void (p === undefined && passes++) });
  await until("its own scan", () => passes === 1);
  const other = watchFolder(g, { debounceMs: 20, settleMs: 0, watch: fakeWatch().watch, onChange: async () => {} });
  await until("a scan after the other started", () => passes === 2);
  await other.close();
  await other.close(); // twice is once
  await until("a scan after the other stopped", () => passes === 3);
  await sleep(500);
  assert.equal(passes, 3, "one for each");
  await one.close();
  await f.close();
  await g.close();
});

test("0.7.2 watch: a program that only watches is not kept running by the scan to come", async () => {
  const code = `import { mkdtempSync } from "node:fs"; import { watchFolder } from ${JSON.stringify(new URL("../src/disk/watch.ts", import.meta.url).href)};
    watchFolder({ root: mkdtempSync(${JSON.stringify(join(tmpdir(), "hsync-watch-"))}), isOwnPath: () => false, indexed: () => undefined }, { settleMs: 60_000, onChange: async () => {} }); console.log("watching");`;
  const p = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  p.stdout.on("data", (b) => (out += b));
  const kill = setTimeout(() => p.kill(), 20_000);
  const exit = await new Promise((ok) => p.on("close", ok));
  clearTimeout(kill);
  assert.equal(exit, 0);
  assert.match(out, /watching/);
});

test("0.6 watch: sync's own paths never start a pass; a burst is one pass", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await f.sync();
  const batches: (string[] | undefined)[] = [];
  const { watch, ctl } = fakeWatch();
  const w = watchFolder(f, { debounceMs: 100, settleMs: 0, watch, onChange: async (p) => void batches.push(p) });
  for (const n of [".hromada/records.log", ".hromada-trash/2026-11-30/x.md", "notes/.abc.hromada.part", ".HROMADA/key"]) ctl.listener!("change", n);
  await sleep(300);
  assert.equal(batches.length, 0, "the pass's own writes are dropped before the debounce");
  for (let i = 0; i < 20; i++) ctl.listener!("rename", `f${i}.md`);
  await sleep(300);
  assert.equal(batches.length, 1, "one pass for the burst");
  assert.equal(batches[0]!.length, 20);
  // events 50 ms apart with 100 ms of quiet asked: still one pass (each event restarts the wait)
  for (let i = 0; i < 6; i++) {
    ctl.listener!("change", `slow${i}.md`);
    await sleep(50);
  }
  await sleep(300);
  assert.equal(batches.length, 2, "the quiet time restarts with each event");
  assert.equal(batches[1]!.length, 6);
  batches.length = 1;
  ctl.listener!("change", null);
  await sleep(300);
  assert.deepEqual(batches[1], undefined, "an event without a name: a full scan");
  assert.equal(batches.length, 2);
  await w.close();
  await f.close();
});

test("0.6 watch: a folder that changed only because a file in it did is not walked again; a gone folder is", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  await fsp.mkdir(join(d, "notes"));
  await fsp.writeFile(join(d, "notes", "a.md"), "a");
  await fsp.writeFile(join(d, "notes", "b.md"), "b");
  await f.sync();
  assert.deepEqual(narrow(["notes", "notes/a.md"], f), ["notes/a.md"]);
  assert.deepEqual(narrow(["notes"], f), ["notes"], "alone it is walked");
  assert.deepEqual(narrow(["new", "new/x.md"], f), ["new", "new/x.md"], "a folder the index does not know is walked");
  // the whole folder deleted, the events name it and one file: the pass still takes the folder and all of it
  await fsp.rm(join(d, "notes"), { recursive: true });
  const r = await f.sync({ paths: narrow(["notes", "notes/a.md"], f) });
  assert.deepEqual(r.recorded.sort(), ["notes", "notes/a.md", "notes/b.md"]);
  assert.deepEqual((await f.sync()).recorded, []);
  await f.close();
});

test("0.6 watch: no watches left - at start or later - falls back to a timed full scan and says why", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  const errors: Error[] = [];
  const batches: (string[] | undefined)[] = [];
  const start = fakeWatch({ throwOnStart: "ENOSPC" });
  const w1 = watchFolder(f, { debounceMs: 50, fallbackMs: 150, watch: start.watch, onError: (e) => errors.push(e), onChange: async (p) => void batches.push(p) });
  assert.equal(w1.watching, false);
  assert.match(errors[0]!.message, /max_user_watches/);
  await sleep(500);
  assert.ok(batches.length >= 2 && batches.filter((b) => b !== undefined).length === 0, `full scans: ${batches.length}`);
  await w1.close();
  // later: a new subfolder used up the last watch
  errors.length = 0;
  batches.length = 0;
  const later = fakeWatch();
  const w2 = watchFolder(f, { debounceMs: 50, fallbackMs: 150, watch: later.watch, onError: (e) => errors.push(e), onChange: async (p) => void batches.push(p) });
  assert.equal(w2.watching, true);
  later.ctl.w!.emit("error", Object.assign(new Error("no watches left"), { code: "ENOSPC" }));
  assert.equal(w2.watching, false);
  assert.match(errors[0]!.message, /fs\.inotify\.max_user_watches/);
  await sleep(400);
  assert.ok(batches.length >= 2 && batches.filter((b) => b !== undefined).length === 0);
  await w2.close();
  await f.close();
});

test("0.6 watch: two machines over a mesh, the watching link sends what changes on its own", async (t) => {
  const root = await tmp();
  const ma = await createMesh({ dir: join(root, "ma"), name: "a" });
  const mb = await joinMesh(ma.createInvite(), { dir: join(root, "mb"), name: "b" });
  t.after(async () => {
    await ma.stop();
    await mb.stop();
  });
  await until("b joins", () => !!ma.member("b"));
  const id = new TextEncoder().encode(ma.id);
  const [da, db] = [await tmp(), await tmp()];
  const a = await SyncFolder.create(da, { meshId: id });
  const b = await SyncFolder.join(db, { meshId: id, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const la = linkFolder(a, ma, { pollMs: 200, watch: { debounceMs: 200 } });
  const lb = linkFolder(b, mb, { pollMs: 200 });
  t.after(async () => {
    await la.close();
    await lb.close();
  });
  await until("they meet", () => la.peers().length > 0 && lb.peers().length > 0);
  await fsp.writeFile(join(da, "hello.md"), "written, nothing called");
  await until("hello.md on b", async () => (await fsp.readFile(join(db, "hello.md"), "utf8").catch(() => "")) === "written, nothing called", 20_000);
});

test("0.6 watch: a full scan slower than the fallback interval never queues more of them", async () => {
  const d = await tmp();
  const f = await SyncFolder.create(d, { meshId });
  let calls = 0;
  const { watch } = fakeWatch({ throwOnStart: "EMFILE" });
  const w = watchFolder(f, { debounceMs: 10, fallbackMs: 50, watch, onError: () => {}, onChange: async () => {
    calls++;
    await sleep(400);
  } });
  await sleep(900);
  await w.close();
  assert.ok(calls <= 3, `${calls} full scans in 900 ms at 400 ms each`);
  await f.close();
});
