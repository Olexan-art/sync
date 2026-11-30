// Stage 0.6: how sync behaves on a large folder (PLAN.md 13). Not a test: run it by hand.
//   node --import tsx bench/scale.ts [files=10000] [--edits=1]
// Prints the time and memory of each step: the first scan of a folder, an unchanged rescan, one edit, the whole folder
// handed to a second replica (receive + apply), and an edit travelling to it.
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { Replica } from "../src/replica.js";

const N = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 10_000);
const meshId = new TextEncoder().encode("bench");
const mb = () => (process.memoryUsage().heapUsed / 1048576).toFixed(0);
const rows: string[][] = [];
async function step<T>(name: string, f: () => Promise<T>): Promise<T> {
  globalThis.gc?.();
  const t0 = performance.now();
  const r = await f();
  rows.push([name, `${((performance.now() - t0) / 1000).toFixed(2)} s`, `${mb()} MB heap`]);
  console.log(rows.at(-1)!.join("  |  "));
  return r;
}

const root = await fsp.mkdtemp(join(tmpdir(), "hsync-bench-"));
const [da, db] = [join(root, "a"), join(root, "b")];
await fsp.mkdir(da);
await fsp.mkdir(db);
await step(`write ${N} files (100 folders, 1-4 KB)`, async () => {
  for (let d = 0; d < 100; d++) await fsp.mkdir(join(da, `dir${d}`));
  const jobs: Promise<void>[] = [];
  for (let i = 0; i < N; i++) {
    jobs.push(fsp.writeFile(join(da, `dir${i % 100}`, `note-${i}.md`), `# note ${i}\n`.padEnd(1024 + (i % 3072), "x")));
    if (jobs.length >= 256) await Promise.all(jobs.splice(0));
  }
  await Promise.all(jobs);
});

const ref: { a?: SyncFolder; b?: SyncFolder } = {};
const a = await SyncFolder.create(da, { meshId, fetch: (s) => ref.b!.localChunk(s), mass: { ratio: 1, min: Number.MAX_SAFE_INTEGER } });
ref.a = a;
const first = await step("a: first scan, record", () => a.sync());
console.log(`   recorded ${first.recorded.length}`);
if (process.env.BENCH_STOP === "scan") {
  await a.close();
  await fsp.rm(root, { recursive: true, force: true });
  process.exit(0);
}
await step("a: unchanged rescan", () => a.sync());
await fsp.writeFile(join(da, "dir7", "note-7.md"), "edited");
await step("a: one edit", () => a.sync());
await fsp.writeFile(join(da, "dir8", "note-8.md"), "edited, by path");
await step("a: one edit, by path (a watcher)", () => a.sync({ paths: ["dir8/note-8.md"] }));
const quarter = Math.floor(N / 4);
for (let i = 0; i < quarter; i++) await fsp.writeFile(join(da, `dir${i % 100}`, `note-${i}.md`), `edited ${i}`);
await step(`a: ${quarter} existing files edited at once`, () => a.sync());
await step("a: persist", () => a.persist());
const log = (await fsp.stat(join(da, ".hromada", "records.log"))).size;
console.log(`   records.log ${(log / 1048576).toFixed(1)} MB`);

const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s), mass: { ratio: 1, min: Number.MAX_SAFE_INTEGER } });
ref.b = b;
await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
await step("b: receive every record", () => b.receive(a.replica.records(), a.replica.stubs()));
const applied = await step("b: apply (write every file)", () => b.sync());
console.log(`   applied ${applied.applied.length}`);
await fsp.writeFile(join(da, "dir9", "note-9.md"), "edited again");
await step("a: one more edit", () => a.sync());
console.log("   counts before receive", JSON.stringify(Replica.counts));
await step("b: receive it", () => b.receive(a.replica.records(), a.replica.stubs()));
console.log("   counts after receive", JSON.stringify(Replica.counts));
await step("b: apply it, no scan (paths: [])", () => b.sync({ paths: [] }));
await step("b: idle full rescan", () => b.sync());
await a.close();
await b.close();
await fsp.rm(root, { recursive: true, force: true });
console.log(`\n${N} files, node ${process.version}, ${process.platform}`);
