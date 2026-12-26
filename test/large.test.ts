// 0.7: large files come beside the passes - several chunks at once, going on after a break, small edits passing by.
import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import * as fsp from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh, type Mesh } from "hromada/mesh";
import * as old from "sync-066";
import { SyncFolder } from "../src/disk/folder.js";
import { nodeFs } from "../src/disk/fs.js";
import { Window } from "../src/disk/window.js";
import { linkFolder, type MeshLike } from "../src/net/transport.js";
import { RIGHTS } from "../src/record.js";
import { Rng } from "./sim.js";

const meshId = new TextEncoder().encode("large-07");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const after = <T>(first: Promise<unknown>, then: () => Promise<T>) => first.then(then);
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
  for (const t0 = Date.now(); !(await ok()); await sleep(20)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
};
/** Bytes nothing else shares. */
function noise(rng: Rng, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i + 4 <= n; i += 4) b.writeUInt32LE(Math.floor(rng.next() * 4294967296), i);
  return b;
}
const same = async (p: string, want: Uint8Array) => fsp.readFile(p).then((b) => b.equals(want), () => false);
const partsIn = async (d: string) => (await fsp.readdir(d, { recursive: true })).filter((n) => n.endsWith(".hromada.part"));

/** Two folders whose chunks go through `gate` (which may hold, refuse or change them). */
async function pair(t: TestContext, o: Parameters<typeof SyncFolder.join>[1] extends infer X ? Partial<X> : never = {}) {
  const [da, db] = [await fsp.mkdtemp(join(tmpdir(), "hsync-la-")), await fsp.mkdtemp(join(tmpdir(), "hsync-lb-"))];
  const a = await SyncFolder.create(da, { meshId });
  const w = { asked: 0, now: 0, most: 0, gate: async (_n: number, get: () => Promise<Uint8Array | undefined>) => get() };
  const fetch = async (s: Uint8Array) => {
    const n = ++w.asked;
    w.most = Math.max(w.most, ++w.now);
    try {
      return await w.gate(n, () => a.localChunk(s));
    } finally {
      w.now--;
    }
  };
  const bo = { meshId, fetch, ...o };
  let b = await SyncFolder.join(db, { ...bo, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const give = async (x: SyncFolder, y: SyncFolder) => {
    await x.persist();
    await y.receive(x.replica.records(), x.replica.stubs());
  };
  t.after(async () => {
    await a.close();
    await b.close();
    for (const d of [da, db]) await fsp.rm(d, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    a, da, db, w,
    get b() {
      return b;
    },
    /** What `a` holds becomes known to `b`. */
    async tell() {
      await a.sync();
      await give(a, b);
    },
    back: () => give(b, a),
    /** The program at b ends and starts again. */
    async restart() {
      await b.close();
      b = await SyncFolder.open(db, bo);
    },
  };
}

test("0.7 large: chunks are asked for several at a time, within a bound, and the file is right", async (t) => {
  const p = await pair(t);
  const big = noise(new Rng(1), 6_000_000);
  await fsp.writeFile(join(p.da, "big.bin"), big);
  await p.tell();
  p.w.gate = async (_n, get) => after(sleep(20), get);
  const r = await p.b.sync();
  assert.deepEqual(r.applied, ["big.bin"], "sync() ends when the file is in place");
  assert.ok(await same(join(p.db, "big.bin"), big));
  assert.ok(p.w.most > 4 && p.w.most <= 36, `${p.w.most} at once`);
  assert.deepEqual(await partsIn(p.db), []);
});

test("0.7 large: a small edit does not wait for a large file, either way", async (t) => {
  const p = await pair(t);
  await fsp.writeFile(join(p.da, "big.bin"), noise(new Rng(2), 3_000_000));
  await p.tell();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  p.w.gate = async (n, get) => (n > 3 && n < 1000 ? after(gate, get) : get());
  const first = p.b.sync();
  await until("the large file is asked for", () => p.w.asked > 3);
  p.w.asked = 1000; // what is asked for from here on is answered at once
  await fsp.writeFile(join(p.da, "small.md"), "from a");
  await p.tell();
  await fsp.writeFile(join(p.db, "mine.md"), "from b");
  const r = await p.b.sync({ wait: false });
  assert.deepEqual(r.recorded, ["mine.md"]);
  assert.deepEqual(r.applied, ["small.md"]);
  assert.equal(await fsp.readFile(join(p.db, "small.md"), "utf8"), "from a");
  open();
  assert.ok((await first).applied.includes("big.bin"));
});

test("0.7 large: after a break the file goes on from what has come - over a restart too, and never with wrong bytes", async (t) => {
  const p = await pair(t);
  const big = noise(new Rng(3), 5_000_000);
  await fsp.writeFile(join(p.da, "big.bin"), big);
  await p.tell();
  const chunks = p.b.replica.view().get("big.bin")!.chunks.length;
  const breakAt = async (n: number) => {
    p.w.asked = 0;
    p.w.gate = async (k, get) => (k > n ? undefined : get());
    const r = await p.b.sync();
    assert.ok(r.skipped.some((s) => s.path === "big.bin" && s.reason.startsWith("missing_chunk")));
    assert.ok(p.b.incomplete);
    assert.ok(!(await fsp.readdir(p.db)).includes("big.bin"));
  };
  const third = Math.floor(chunks / 3);
  await breakAt(third);
  await breakAt(third); // the same run goes on
  await p.restart();
  // the power went: a part of what was written is not what was sent, and there is more after it
  const [name] = await partsIn(p.db);
  const part = join(p.db, name!);
  const got = await fsp.readFile(part);
  assert.ok(got.equals(big.subarray(0, got.length)) && got.length > big.length / 2);
  got.fill(0, Math.floor(got.length * 0.9));
  await fsp.writeFile(part, Buffer.concat([got, Buffer.alloc(1_000_000, 1)]));
  p.w.asked = 0;
  p.w.gate = async (_n, get) => get();
  await p.b.sync();
  assert.ok(await same(join(p.db, "big.bin"), big));
  assert.ok(p.w.asked < chunks / 2, `${p.w.asked} of ${chunks} chunks asked for again`);
  assert.deepEqual(await partsIn(p.db), []);
  assert.ok(!p.b.incomplete);
});

test("0.7 large: a file that changes while it comes: the new version comes, with what the two share not asked for twice", async (t) => {
  const p = await pair(t);
  const rng = new Rng(4);
  const v1 = noise(rng, 4_000_000);
  await fsp.writeFile(join(p.da, "big.bin"), v1);
  await p.tell();
  p.w.gate = async (n, get) => (n > 45 ? after(sleep(5), async () => undefined) : get());
  await p.b.sync();
  await p.restart(); // and it changes while b is off
  const v2 = Buffer.concat([noise(rng, 50_000), v1.subarray(0, 3_900_000), noise(rng, 10_000)]);
  await fsp.writeFile(join(p.da, "big.bin"), v2);
  await p.tell();
  const chunks = p.b.replica.view().get("big.bin")!.chunks.length;
  p.w.asked = 0;
  p.w.gate = async (_n, get) => after(sleep(5), get);
  const run = p.b.sync();
  await until("some of it", () => p.w.asked > 5);
  // and once more, while it comes
  const v3 = Buffer.concat([v2, noise(rng, 30_000)]);
  await fsp.writeFile(join(p.da, "big.bin"), v3);
  await p.tell();
  await p.b.sync();
  await run;
  assert.ok(await same(join(p.db, "big.bin"), v3));
  assert.ok(p.w.asked < chunks, `${p.w.asked} asked for, ${chunks} chunks in one version`);
  assert.deepEqual(await partsIn(p.db), []);
});

test("0.7 large: a file deleted while it comes leaves nothing behind; parts nothing waits for go when they are old", async (t) => {
  const p = await pair(t);
  await fsp.writeFile(join(p.da, "big.bin"), noise(new Rng(5), 3_000_000));
  await p.tell();
  p.w.gate = async (n, get) => (n > 10 ? new Promise(() => {}) : get());
  const run = p.b.sync();
  await until("a part", async () => (await partsIn(p.db)).length === 1);
  await fsp.rm(join(p.da, "big.bin"));
  await p.tell();
  await p.b.sync();
  await run;
  assert.deepEqual(await partsIn(p.db), []);
  const [stale, fresh, own] = [".0123456789abcdef-0123456789abcdef.hromada.part", ".0123456789abcdee.hromada.part", "notes.hromada.part"].map((n) => join(p.db, n));
  for (const f of [stale!, fresh!, own!]) await fsp.writeFile(f, "x");
  for (const f of [stale!, own!]) await fsp.utimes(f, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  await p.b.sync();
  assert.deepEqual((await partsIn(p.db)).sort(), [fresh!, own!].map((f) => f.slice(p.db.length + 1)).sort(), "only a part by its name, and only an old one");
});

test("0.7 large: the old version stays in place until the new one is whole, then goes to the trash", async (t) => {
  const p = await pair(t);
  const rng = new Rng(6);
  const v1 = noise(rng, 2_000_000), v2 = noise(rng, 2_500_000);
  await fsp.writeFile(join(p.da, "big.bin"), v1);
  await p.tell();
  await p.b.sync();
  await fsp.writeFile(join(p.da, "big.bin"), v2);
  await p.tell();
  p.w.asked = 0;
  p.w.gate = async (n, get) => (n > 12 ? undefined : get());
  await p.b.sync();
  assert.ok(await same(join(p.db, "big.bin"), v1));
  p.w.gate = async (_n, get) => get();
  assert.deepEqual((await p.b.sync()).applied, ["big.bin"]);
  assert.ok(await same(join(p.db, "big.bin"), v2));
  assert.ok(await same(join(p.db, p.b.trashed().at(-1)!.trash), v1));
});

test("0.7 large: an edit made here while the network's version comes is never written over: both are kept", async (t) => {
  const p = await pair(t);
  const rng = new Rng(7);
  await fsp.writeFile(join(p.da, "big.bin"), noise(rng, 2_000_000));
  await p.tell();
  await p.b.sync();
  const theirs = noise(rng, 2_100_000);
  await fsp.writeFile(join(p.da, "big.bin"), theirs);
  await p.tell();
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  p.w.asked = 0;
  p.w.gate = async (n, get) => (n > 8 ? after(gate, get) : get());
  const run = p.b.sync();
  await until("it is on its way", () => p.w.asked > 8);
  await fsp.writeFile(join(p.db, "big.bin"), "mine, made meanwhile");
  open();
  await run;
  await p.b.sync();
  await p.back();
  await p.tell();
  await p.b.sync();
  const files = (await fsp.readdir(p.db)).filter((n) => n.startsWith("big"));
  assert.equal(files.length, 2, files.join(", "));
  const all = await Promise.all(files.map((n) => fsp.readFile(join(p.db, n))));
  assert.ok(all.some((b) => b.equals(theirs)) && all.some((b) => b.toString() === "mine, made meanwhile"));
});

test("0.7 large: in receive mode a local edit steps aside only when the network's file is here", async (t) => {
  const p = await pair(t, { mode: "receive" });
  const rng = new Rng(8);
  await fsp.writeFile(join(p.da, "big.bin"), noise(rng, 2_000_000));
  await p.tell();
  await p.b.sync();
  await fsp.writeFile(join(p.db, "big.bin"), "a hotfix");
  const v2 = noise(rng, 2_000_000);
  await fsp.writeFile(join(p.da, "big.bin"), v2);
  await p.tell();
  p.w.gate = async () => undefined;
  await p.b.sync();
  assert.equal(await fsp.readFile(join(p.db, "big.bin"), "utf8"), "a hotfix");
  p.w.gate = async (_n, get) => get();
  await p.b.sync();
  assert.ok(await same(join(p.db, "big.bin"), v2));
  assert.equal((await fsp.readdir(p.db)).filter((n) => /^big\.local-/.test(n)).length, 1);
  // a small one that fails after the local file stepped aside comes with the next pass
  await fsp.writeFile(join(p.da, "s.txt"), "1");
  await p.tell();
  await p.b.sync();
  await fsp.writeFile(join(p.db, "s.txt"), "local");
  await fsp.writeFile(join(p.da, "s.txt"), "2");
  await p.tell();
  p.w.gate = async () => undefined;
  await p.b.sync();
  p.w.gate = async (_n, get) => get();
  await p.b.sync();
  assert.equal(await fsp.readFile(join(p.db, "s.txt"), "utf8"), "2");
});

test("0.7 large: wrong bytes are never written; a full disk leaves no part; closing meanwhile leaves the folder free", async (t) => {
  const p = await pair(t);
  const big = noise(new Rng(9), 3_000_000);
  await fsp.writeFile(join(p.da, "big.bin"), big);
  await p.tell();
  p.w.gate = async (n, get) => (n === 9 ? get().then((b) => (b ? Buffer.alloc(b.length, 7) : b)) : get());
  await p.b.sync();
  assert.ok(!(await fsp.readdir(p.db)).includes("big.bin"));
  p.w.gate = async (_n, get) => get();
  const disk = p.b as unknown as { fs: typeof nodeFs };
  const full = async (_p: string, _k: unknown, pieces?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) => {
    for await (const _ of pieces ?? []) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  };
  disk.fs = { ...nodeFs, writeOn: full };
  const r = await p.b.sync();
  assert.ok(r.skipped.some((s) => s.reason.startsWith("ENOSPC")));
  assert.deepEqual(await partsIn(p.db), []);
  disk.fs = nodeFs;
  p.w.asked = 0;
  p.w.gate = async (n, get) => (n > 10 ? new Promise(() => {}) : get());
  const run = p.b.sync();
  await until("it is on its way", () => p.w.asked > 10);
  await p.restart(); // close() does not wait for chunks that never come
  await run;
  p.w.gate = async (_n, get) => get();
  await p.b.sync();
  assert.ok(await same(join(p.db, "big.bin"), big));
});

test("0.7 large: many at once, in new folders, with breaks: all of them come", async (t) => {
  const p = await pair(t);
  const rng = new Rng(10);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < 8; n++) files.set(`d${n % 3}/deep/${n}.bin`, noise(rng, 1_300_000));
  for (const [f, b] of files) {
    await fsp.mkdir(join(p.da, f, ".."), { recursive: true });
    await fsp.writeFile(join(p.da, f), b);
  }
  await p.tell();
  for (let round = 0; round < 60 && (round === 0 || p.b.incomplete); round++) {
    p.w.gate = async (_n, get) => (rng.next() < 0.03 ? undefined : get());
    await p.b.sync();
  }
  for (const [f, b] of files) assert.ok(await same(join(p.db, f), b), f);
  assert.deepEqual(await partsIn(p.db), []);
});

const WORLDS = Number(process.env.LARGE_FUZZ_RUNS) || 6;
test(`0.7 large: ${WORLDS} worlds of edits on both sides, breaks, restarts and damaged parts end the same, with nothing written lost`, { timeout: 600_000 }, async (t) => {
  for (let seed = 1; seed <= WORLDS; seed++) {
    const p = await pair(t);
    const rng = new Rng(seed * 7919);
    const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
    const written = new Map<string, string>();
    const running: Promise<unknown>[] = [];
    let last = noise(rng, 2_000_000);
    p.w.gate = async (_n, get) => {
      const x = rng.next();
      if (x < 0.02) return undefined;
      if (x < 0.3) await sleep(rng.int(6));
      const b = await get();
      return b && x > 0.99 ? Buffer.alloc(b.length, 1) : b;
    };
    for (let step = 0; step < 25; step++) {
      const x = rng.int(10);
      const file = `f${rng.int(2)}.bin`;
      if (x < 3) {
        const cut = rng.int(last.length);
        last = Buffer.concat([last.subarray(0, cut), noise(rng, 4 * (1 + rng.int(200_000))), last.subarray(Math.min(last.length, cut + rng.int(300_000)))]).subarray(0, 3_000_000);
        const d = x < 2 ? p.da : p.db;
        // what a person writes over is given up by them (another replica may not have had its bytes yet)
        await fsp.readFile(join(d, file)).then((b) => written.delete(sha(b)), () => {});
        await fsp.writeFile(join(d, file), last);
        written.set(sha(last), `${file} step ${step}`);
        await (x < 2 ? p.a : p.b).sync({ wait: false });
      } else if (x < 5) await p.tell();
      else if (x < 6) await p.back();
      else if (x < 8) running.push(p.b.sync());
      else if (x < 9) await p.a.sync();
      else {
        await p.restart();
        for (const n of await partsIn(p.db)) {
          const f = join(p.db, n);
          const b = await fsp.readFile(f);
          if (rng.next() < 0.5) b.fill(0, rng.int(b.length + 1));
          await fsp.writeFile(f, b.subarray(0, rng.next() < 0.3 ? rng.int(b.length + 1) : b.length));
        }
      }
    }
    await Promise.all(running);
    p.w.gate = async (_n, get) => get();
    p.a.useFetch((s) => p.b.localChunk(s));
    for (let k = 0; k < 4; k++) {
      await p.b.sync();
      await p.back();
      await p.tell();
    }
    // a part of a file that is no more, left by an earlier run, waits its day
    for (const n of await partsIn(p.db)) await fsp.utimes(join(p.db, n), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
    await p.b.sync();
    const tree = async (d: string) => Object.fromEntries(await Promise.all((await fsp.readdir(d)).filter((n) => !n.startsWith(".")).sort().map(async (n) => [n, sha(await fsp.readFile(join(d, n)))])));
    const [ta, tb] = [await tree(p.da), await tree(p.db)];
    assert.deepEqual(tb, ta, `world ${seed}`);
    if (!p.b.incomplete) assert.deepEqual(await partsIn(p.db), [], `world ${seed}`);
    // every version a pass recorded is in a folder or a trash
    const held = new Set(Object.values(ta));
    for (const f of [p.a, p.b]) for (const it of f.trashed()) held.add(sha(await fsp.readFile(join(f.root, it.trash))));
    for (const [h, what] of written) assert.ok(held.has(h), `world ${seed}: ${what} is nowhere`);
  }
});

test("0.7 window: opens while answers are quick, halves when they are not, and small files go first", async () => {
  const w = new Window();
  for (let n = 0; n < 60; n++) await w.run(async () => {});
  assert.equal(w.limit, 32);
  await Promise.all(Array.from({ length: 32 }, () => w.run(() => sleep(1200))));
  assert.ok(w.limit >= 16 && w.limit < 32, `${w.limit}: once for all that was on its way together`);
  w.limit = 1;
  const order: string[] = [];
  const one = (n: string, later: boolean) => w.run(async () => {
    await sleep(5);
    order.push(n);
  }, later);
  const all = [one("first", true), one("large", true), one("large", true), one("small", false)];
  await Promise.all(all);
  assert.deepEqual(order.slice(0, 2), ["first", "small"]);
});

// ---------- with replicas of 0.6.6 ----------

/** Meshes that all know each other. */
async function meshes(t: TestContext, names: string[]) {
  const root = await fsp.mkdtemp(join(tmpdir(), "hsync-lm-"));
  const ms: Mesh[] = [await createMesh({ dir: join(root, names[0]!), name: names[0]! })];
  for (const n of names.slice(1)) ms.push(await joinMesh(ms[0]!.createInvite(), { dir: join(root, n), name: n }));
  await until("the meshes meet", () => ms.every((m) => m.members().length >= names.length - 1));
  const dirs = await Promise.all(names.map(async (n) => {
    await fsp.mkdir(join(root, `d-${n}`));
    return join(root, `d-${n}`);
  }));
  t.after(async () => {
    for (const m of ms) await m.stop();
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { ms, dirs, meshId: new TextEncoder().encode(ms[0]!.id) };
}

test("0.7 with 0.6.6: large and small files go both ways between the two versions", async (t) => {
  const { ms, dirs, meshId } = await meshes(t, ["new", "old"]);
  const a = await SyncFolder.create(dirs[0]!, { meshId });
  const b = await old.SyncFolder.join(dirs[1]!, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const la = linkFolder(a, ms[0]!, { pollMs: 100 }), lb = old.linkFolder(b, ms[1]!, { pollMs: 100 });
  const rng = new Rng(12);
  const [x, y] = [noise(rng, 5_000_000), noise(rng, 5_000_000)];
  await fsp.writeFile(join(dirs[0]!, "new.bin"), x);
  await fsp.writeFile(join(dirs[0]!, "new.md"), "new");
  await la.syncNow();
  await until("at the old one", () => same(join(dirs[1]!, "new.bin"), x));
  await fsp.writeFile(join(dirs[1]!, "old.bin"), y);
  await fsp.writeFile(join(dirs[1]!, "new.md"), "edited by the old one");
  await lb.syncNow();
  await until("at the new one", () => same(join(dirs[0]!, "old.bin"), y));
  await until("the edit", async () => (await fsp.readFile(join(dirs[0]!, "new.md"), "utf8").catch(() => "")) === "edited by the old one");
  await lb.close();
  await la.close();
  // a folder 0.7 has written opens in 0.6.6, and the other way round
  const c = await old.SyncFolder.open(dirs[0]!, { meshId });
  assert.deepEqual((await c.sync()).recorded, []);
  await c.close();
  const d = await SyncFolder.open(dirs[1]!, { meshId });
  assert.deepEqual((await d.sync()).recorded, []);
  await d.close();
});

/** An author, a relay (0.7) and a last one that never meets the author, all met; `gate`: what the relay's asking for a
 * chunk waits for. */
async function relayed(t: TestContext, last: string, gate: () => Promise<unknown>) {
  const { ms, dirs, meshId } = await meshes(t, ["author", "relay", "last"]);
  const seeing = (m: Mesh, names: string[], wait?: () => Promise<unknown>): MeshLike =>
    new Proxy(m, {
      get(o, k) {
        if (k === "members") return () => m.members().filter((x) => names.includes(x.name ?? ""));
        if (k === "call" && wait)
          return async (...a: Parameters<Mesh["call"]>) => {
            if (a[1] === "pvm-sync-chunk") await wait();
            return m.call(...a);
          };
        const v = Reflect.get(o, k);
        return typeof v === "function" ? v.bind(o) : v;
      },
    }) as unknown as MeshLike;
  const lib = last === "0.7" ? { SyncFolder, linkFolder } : (old as unknown as { SyncFolder: typeof SyncFolder; linkFolder: typeof linkFolder });
  const a = await SyncFolder.create(dirs[0]!, { meshId });
  const jo = { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner };
  const b = await SyncFolder.join(dirs[1]!, jo);
  const c = await lib.SyncFolder.join(dirs[2]!, jo);
  for (const f of [b, c]) await a.grant(f.replica.principal, RIGHTS.read | RIGHTS.write);
  const links = [linkFolder(a, seeing(ms[0]!, ["relay"]), { pollMs: 100 }), linkFolder(b, seeing(ms[1]!, ["author", "last"], gate), { pollMs: 100 }), lib.linkFolder(c, seeing(ms[2]!, ["relay"]), { pollMs: 100 })] as const;
  await links[0].syncNow();
  await until("all have met", () => c.replica.mayWrite(c.replica.principal));
  const big = noise(new Rng(13), 4_000_000);
  return {
    a, b, c, dirs, links, big,
    lastDev: ms[2]!.dev,
    async send() {
      await fsp.writeFile(join(dirs[0]!, "big.bin"), big);
      await links[0].syncNow();
    },
    async arrives() {
      await until("at the last one", () => same(join(dirs[2]!, "big.bin"), big));
      for (const l of [...links].reverse()) await l.close();
    },
  };
}

for (const last of ["0.7", "0.6.6"])
  test(`0.7 relay: a large file travels on through a replica to a ${last} one its author never meets`, async (t) => {
    const w = await relayed(t, last, () => sleep(60));
    await w.send();
    await w.arrives();
  });

test("0.7 relay: a 0.6.6 one is not told of a file still on its way to the relay, hears the rest, and gets it after", async (t) => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let asks = 0;
  const w = await relayed(t, "0.6.6", () => {
    asks++;
    return gate;
  });
  await w.send();
  await until("the relay asks for it", () => asks > 0);
  await fsp.writeFile(join(w.dirs[1]!, "relay.md"), "written at the relay");
  const pass = w.links[1].syncNow({ paths: ["relay.md"] }); // ends when the large file is here
  await w.links[2].syncNow();
  await until("the relay's own file", async () => (await fsp.readFile(join(w.dirs[2]!, "relay.md"), "utf8").catch(() => "")) === "written at the relay");
  assert.ok(!w.c.replica.view().has("big.bin"));
  open();
  await pass;
  await w.arrives();
});

test("0.7 relay: a 0.6.6 one that asks between the news at the relay and the relay's pass still gets the file", async (t) => {
  const w = await relayed(t, "0.6.6", () => sleep(5));
  const real = w.b.receive.bind(w.b);
  let asked = 0;
  w.b.receive = async (...x) => {
    const n = await real(...x);
    if (n && w.b.replica.view().has("big.bin") && !asked++) await w.links[2].syncNow(); // its whole pass, just then
    return n;
  };
  await w.send();
  await w.arrives();
  assert.equal(asked, 1);
});

test("0.7 relay: every chunk is to be had while the file is being put in place, under one name or the other", async (t) => {
  const w = await relayed(t, "0.6.6", () => sleep(1));
  const disk = w.b as unknown as { fs: typeof nodeFs };
  const ask = async (x: object) => {
    const got = await Promise.all(w.b.replica.view().get("big.bin")!.chunks.map((c) => w.links[1].answerChunk(w.lastDev, { sha: Buffer.from(c.sha).toString("hex"), ...x })));
    return got.filter((r) => !(r as { data: string | null }).data).length;
  };
  let lacking: number | undefined;
  disk.fs = { ...nodeFs, renameNew: async (from, to) => {
    await nodeFs.renameNew!(from, to);
    if (!to.endsWith("big.bin")) return;
    const asking = ask({}); // the part's name is gone, and the file is not known under its own yet
    await sleep(250);
    void asking.then((n) => (lacking = n));
  } };
  await w.send();
  await until("the answers", () => lacking !== undefined);
  assert.equal(lacking, 0);
  await w.arrives();
});

test("0.7 link: a file broken off goes on by itself when the peer is there again, with nothing else changing", async (t) => {
  const { ms, dirs, meshId } = await meshes(t, ["a", "b"]);
  const a = await SyncFolder.create(dirs[0]!, { meshId });
  const b = await SyncFolder.join(dirs[1]!, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  let asked = 0, here = true;
  const flaky = new Proxy(ms[1]!, {
    get(o, k) {
      if (k === "members") return () => (here ? ms[1]!.members() : []);
      if (k === "call")
        return async (...x: Parameters<Mesh["call"]>) => {
          if (x[1] === "pvm-sync-chunk" && ++asked === 25) here = false;
          if (!here) throw new Error("not connected");
          return ms[1]!.call(...x);
        };
      const v = Reflect.get(o, k);
      return typeof v === "function" ? v.bind(o) : v;
    },
  }) as unknown as MeshLike;
  const la = linkFolder(a, ms[0]!, { pollMs: 50 }), lb = linkFolder(b, flaky, { pollMs: 50 });
  const big = noise(new Rng(14), 4_000_000);
  await fsp.writeFile(join(dirs[0]!, "big.bin"), big);
  await la.syncNow();
  await until("broken off", () => !here && b.incomplete);
  const chunks = b.replica.view().get("big.bin")!.chunks.length;
  await sleep(300);
  here = true;
  await until("the whole file", () => same(join(dirs[1]!, "big.bin"), big), 10_000);
  assert.ok(asked < chunks + 40, `${asked} asked for, ${chunks} chunks`);
  await lb.close();
  await la.close();
});

test("0.7 link: every pass still goes through folder.sync, the ones that place large files too (apps listen there)", async (t) => {
  const { ms, dirs, meshId } = await meshes(t, ["a", "b"]);
  const a = await SyncFolder.create(dirs[0]!, { meshId });
  const b = await SyncFolder.join(dirs[1]!, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  const heard: string[] = [];
  const real = b.sync.bind(b);
  b.sync = async (o) => {
    const r = await real(o);
    heard.push(...r.applied);
    return r;
  };
  const la = linkFolder(a, ms[0]!, { pollMs: 50 }), lb = linkFolder(b, ms[1]!, { pollMs: 50 });
  await fsp.writeFile(join(dirs[0]!, "big.bin"), noise(new Rng(15), 3_000_000));
  await fsp.writeFile(join(dirs[0]!, "small.md"), "1");
  await la.syncNow();
  await until("both heard of", () => heard.length >= 2);
  assert.deepEqual(heard.sort(), ["big.bin", "small.md"]);
  await lb.close();
  await la.close();
});

test("0.7 disk: a file made at the very moment the network's is put in place is never written over", async (t) => {
  const p = await pair(t);
  const disk = p.b as unknown as { fs: typeof nodeFs };
  const at = (name: string, text: string) => {
    disk.fs = { ...nodeFs, renameNew: async (from, to) => {
      if (to.endsWith(name)) await fsp.writeFile(to, text);
      return nodeFs.renameNew!(from, to);
    } };
  };
  await fsp.writeFile(join(p.da, "new.txt"), "theirs");
  await fsp.writeFile(join(p.da, "old.txt"), "v1");
  await p.tell();
  at("new.txt", "mine");
  const r = await p.b.sync();
  assert.deepEqual(r.applied, ["old.txt"]);
  assert.ok(r.skipped.some((s) => s.path === "new.txt" && s.retry));
  assert.equal(await fsp.readFile(join(p.db, "new.txt"), "utf8"), "mine");
  // the same while a file is replaced: the old version is in the trash already
  await fsp.writeFile(join(p.da, "old.txt"), "v2");
  await p.tell();
  at("old.txt", "mine too");
  await p.b.sync();
  assert.equal(await fsp.readFile(join(p.db, "old.txt"), "utf8"), "mine too");
  disk.fs = nodeFs;
  await p.b.sync();
  const kept = await Promise.all((await fsp.readdir(p.db)).filter((n) => n.endsWith(".txt")).map((n) => fsp.readFile(join(p.db, n), "utf8")));
  assert.deepEqual(kept.sort(), ["mine", "mine too", "theirs", "v2"]);
  assert.equal(await fsp.readFile(join(p.db, p.b.trashed()[0]!.trash), "utf8"), "v1");
  assert.deepEqual(await partsIn(p.db), []);
  // a disk without hard links
  disk.fs = { ...nodeFs, renameNew: undefined } as unknown as typeof nodeFs;
  await fsp.writeFile(join(p.da, "more.txt"), "1");
  await p.tell();
  assert.ok((await p.b.sync()).applied.includes("more.txt"));
});
