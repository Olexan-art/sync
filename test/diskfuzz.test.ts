// Stage 0.3 fuzz on real folders: three replicas in temporary folders take random edits, deletes, new folders, syncs,
// exchanges and restarts; then everyone syncs until nothing moves. Every replica must hold the same files, and every
// content written must still be there unless a person replaced or deleted it on a disk that showed it.
// More: DISK_FUZZ_RUNS=50 DISK_FUZZ_STEPS=80 npm test
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Replica } from "../src/replica.js";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { hex } from "../src/enc.js";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { Rng } from "./sim.js";

const RUNS = Number(process.env.DISK_FUZZ_RUNS) || 6;
const STEPS = Number(process.env.DISK_FUZZ_STEPS) || 50;
const FIRST = Number(process.env.DISK_FUZZ_SEED) || 1;
const meshId = new TextEncoder().encode("disk-fuzz");
const PATHS = ["a.txt", "b.txt", "docs/c.md", "docs/d.md", "docs/deep/e.txt", "f.bin"];
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

async function tree(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (rel: string) => {
    for (const e of await fsp.readdir(join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (p === ".hromada" || p === ".hromada-trash") continue;
      if (e.isDirectory()) await walk(p);
      else out.set(p, sha(await fsp.readFile(join(dir, p))));
    }
  };
  await walk("");
  return out;
}

async function world(seed: number) {
  const rng = new Rng(seed);
  const dirs = await Promise.all([0, 1, 2].map(() => fsp.mkdtemp(join(tmpdir(), "hsync-fz-"))));
  const folders: SyncFolder[] = [];
  const chunkOf = async (s: Uint8Array) => {
    for (const f of folders) {
      const got = await f.localChunk(s);
      if (got) return got;
    }
    return undefined;
  };
  const opts = { meshId, fetch: chunkOf, random: (n: number) => rng.bytes(n) };
  folders.push(await SyncFolder.create(dirs[0]!, opts));
  const { folderId, owner } = folders[0]!.replica.folder;
  for (const d of dirs.slice(1)) folders.push(await SyncFolder.join(d, { ...opts, folderId, owner }));
  for (const f of folders.slice(1)) folders[0]!.replica.grant(f.replica.principal, RIGHTS.read | RIGHTS.write);
  const exchange = async (x: SyncFolder, y: SyncFolder) => {
    await x.persist();
    await y.receive(x.replica.records(), x.replica.stubs());
  };
  for (const f of folders.slice(1)) await exchange(folders[0]!, f);

  const written = new Set<string>(); // contents a person wrote
  const origin = new Map<string, string>();
  const superseded = new Set<string>(); // contents a person replaced or deleted while seeing them
  const log: string[] = [];
  const say = (x: string) => {
    log.push(x);
    if (process.env.DISK_FUZZ_TRACE) console.log(x);
  };
  let n = 0;
  for (let step = 0; step < STEPS; step++) {
    const i = rng.int(3);
    const f = folders[i]!;
    const dir = dirs[i]!;
    const roll = rng.next();
    if (roll < 0.35) {
      const p = rng.pick(PATHS);
      const text = `content ${seed}-${n++} ` + "x".repeat(rng.int(3) ? 10 : 70_000);
      try {
        superseded.add(sha(await fsp.readFile(join(dir, p))));
      } catch {}
      await fsp.mkdir(join(dir, p, ".."), { recursive: true });
      // a file may sit where a folder must go (or the reverse): that edit simply cannot be made on this disk
      const ok = await fsp.writeFile(join(dir, p), text).then(() => true, () => false);
      if (ok) {
        written.add(sha(text));
        origin.set(sha(text), `folder ${i} wrote ${p} at step ${step}`);
        await fsp.utimes(join(dir, p), new Date(), new Date(1_700_000_000_000 + rng.int(4) * 1000));
        say(`${i} write ${p}`);
      }
    } else if (roll < 0.45) {
      const all = [...(await tree(dir)).keys()];
      if (!all.length) continue;
      const p = rng.pick(all);
      superseded.add(sha(await fsp.readFile(join(dir, p))));
      await fsp.rm(join(dir, p));
      say(`${i} delete ${p}`);
    } else if (roll < 0.75) {
      await f.sync();
      if (process.env.DISK_FUZZ_TRACE) console.log(step, "sync", i, folders.map((x) => x.replica.records().length));
      say(`${i} sync`);
    } else if (roll < 0.95) {
      const j = (i + 1 + rng.int(2)) % 3;
      await exchange(f, folders[j]!);
      say(`${i} -> ${j}`);
    } else {
      await f.close();
      folders[i] = await SyncFolder.open(dir, opts);
      say(`${i} restart`);
    }
  }
  // heal: everyone syncs and meets everyone until nothing changes
  const last: unknown[] = [];
  for (let round = 0; round < 8; round++) {
    // the first round is the periodic integrity pass: it hashes every file whatever its size and times say (a rewrite
    // of the same size with mtime set back, as this fuzz does on purpose, can slip past ctime on NTFS for a moment)
    for (const [k, f] of folders.entries()) last[k] = await f.sync({ full: round === 0 });
    for (const x of folders) for (const y of folders) if (x !== y) await exchange(x, y);
    for (const f of folders) await f.sync();
    if (process.env.DISK_FUZZ_TRACE) console.log("heal", round, folders.map((f) => f.replica.records().length));
  }
  const trees = await Promise.all(dirs.map(tree));
  const problems: string[] = [];
  const first = JSON.stringify([...trees[0]!].sort());
  for (const t of trees.slice(1)) if (JSON.stringify([...t].sort()) !== first) problems.push("folders differ");
  if (process.env.DISK_FUZZ_TRACE && problems.length) {
    const all = new Set(trees.flatMap((t) => [...t.keys()]));
    for (const p of [...all].sort()) {
      const v = trees.map((t) => t.get(p)?.slice(0, 6) ?? "-");
      if (new Set(v).size > 1) console.log("DIFF", p, v.join(" "));
    }
    console.log("LAST", JSON.stringify(last.map((r) => (r as { skipped: unknown[] }).skipped)).slice(0, 400));
    for (const p of new Set((last as { skipped: { path: string }[] }[]).flatMap((r) => r.skipped.map((x) => x.path)))) {
      const e = folders[0]!.replica.view().get(p);
      const c = e?.sha256 ? hex(e.sha256) : "?";
      console.log("MISSING", p, c.slice(0, 12), "<-", origin.get(c) ?? "not written by a person");
      folders.forEach((f, k) => {
        const idx = (f as unknown as { index: Map<string, { sha256?: string }> }).index;
        const inIdx = [...idx].filter(([, v]) => v.sha256 === c).map(([q]) => q);
        const inTrash = f.trashed().filter((t) => t.sha256 === c).map((t) => t.trash);
        console.log("   folder", k, "index:", inIdx.join(",") || "-", "trash:", inTrash.join(",") || "-");
      });
    }
    for (const p of ["f.bin", "b.txt"]) {
      const e = folders[0]!.replica.view().get(p);
      if (!e) continue;
      for (const c of e.chunks) {
        const got = await Promise.all(folders.map((f) => f.localChunk(c.sha)));
        console.log("CHUNK", p, hex(c.sha).slice(0, 12), c.len, got.map((g) => (g ? g.length : "none")).join(" "));
      }
      folders.forEach((f, k) => {
        const idx = (f as unknown as { index: Map<string, { sha256?: string; chunks: [number, string][]; size: number }> }).index.get(p);
        console.log("   idx", k, idx?.sha256?.slice(0, 12), idx?.size, JSON.stringify(idx?.chunks.map(([l, h]) => [l, h.slice(0, 8)])));
      });
    }
    console.log("STATE", folders.map((f) => [f.replica.records().length, f.replica.stubs().length, f.replica.view().get("f.bin")?.sha256 ? hex(f.replica.view().get("f.bin")!.sha256!).slice(0, 8) : "-", f.replica.state().conflicts.size, f.replica.canWrite()].join("/")).join("  "));
    console.log("LASTF", JSON.stringify(last.map((r) => (r as { skipped: { path: string; reason: string }[] }).skipped.filter((x) => x.path === "f.bin" || x.path === "b.txt"))));
    {
      const st = folders[0]!.replica.state();
      const id = (r: { replicaId: Uint8Array; epoch: Uint8Array; counter: number }) => hex(r.replicaId).slice(0, 4) + "/" + hex(r.epoch).slice(0, 4) + ":" + r.counter;
      const who = (r: { replicaId: Uint8Array }) => folders.findIndex((f) => hex(f.replica.replicaId) === hex(r.replicaId));
      for (const h of [...st.accepted].filter((x) => x.rec.path === (process.env.DISK_FUZZ_PATH ?? "a.txt"))) console.log("REC", h.rec.kind, id(h.rec), "by", who(h.rec), h.rec.sha256 ? hex(h.rec.sha256).slice(0, 8) : "", "vec", (h.rec.vector ?? []).map(id).join(","), h.rec.kind === "resolve" ? "parents " + h.rec.parents!.map(id).join(",") : "");
      console.log("HEADS", (st.heads.get(process.env.DISK_FUZZ_PATH ?? "a.txt") ?? []).map((h) => h.held!.rec.kind + " " + id(h.held!.rec)).join(" | "));
    }
    console.log("LOG", log.join(" | "));
    console.log("VIEW", folders.map((f) => [...f.replica.view().keys()].sort().join(",")).join(" | "));
  }
  const present = new Set(trees[0]!.values());
  for (const c of written) if (!present.has(c) && !superseded.has(c)) problems.push(`lost ${c.slice(0, 12)}`);
  for (const f of folders) await f.close();
  for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
  return { problems, log };
}

// 0.6: every in-place update of the state is checked against computing it whole (Replica.hold throws on a difference)
if (process.env.SYNC_CHECK_STATE !== "0") process.env.SYNC_CHECK_STATE = "1";

test.after(() => {
  // the fast path must really have run here, or the check above proved nothing
  assert.ok(Replica.counts.fast > 0, `no in-place state update in the fuzz (${JSON.stringify(Replica.counts)})`);
  console.log(`# state updates in place ${Replica.counts.fast}, computed whole ${Replica.counts.full}`);
});
test(`disk fuzz: ${RUNS} worlds x ${STEPS} steps on real folders converge without losing content`, async () => {
  const failed: string[] = [];
  for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
    const { problems, log } = await world(seed);
    if (problems.length) failed.push(`seed ${seed}: ${problems.slice(0, 3).join("; ")}\n  ${log.slice(-12).join("\n  ")}`);
  }
  assert.deepEqual(failed, []);
});
