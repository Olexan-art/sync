// Stage 0.6: what the memory of a large folder is made of. Not a test: run it by hand.
//   node --expose-gc --import tsx bench/heap.ts [files=5000]
// Builds a folder (scan + record) and a second replica that received and applied it, then takes a heap snapshot and
// sums the shallow size by object type (constructor), and counts the typed arrays by their length.
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHeapSnapshot } from "node:v8";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";

const N = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 5000);
const meshId = new TextEncoder().encode("heap");
const root = await fsp.mkdtemp(join(tmpdir(), "hsync-heap-"));
const [da, db] = [join(root, "a"), join(root, "b")];
await fsp.mkdir(da);
await fsp.mkdir(db);
for (let d = 0; d < 100; d++) await fsp.mkdir(join(da, `dir${d}`));
for (let i = 0; i < N; i++) await fsp.writeFile(join(da, `dir${i % 100}`, `note-${i}.md`), `# note ${i}\n`.padEnd(1024 + (i % 3072), "x"));
const ref: { a?: SyncFolder; b?: SyncFolder } = {};
const mass = { ratio: 1, min: Number.MAX_SAFE_INTEGER };
let a: SyncFolder | undefined = await SyncFolder.create(da, { meshId, mass, fetch: (s) => ref.b!.localChunk(s) });
ref.a = a;
await a.sync();
await a.persist();
const which = process.argv.includes("--b") ? "b" : "a";
const keep: SyncFolder[] = [];
if (which === "b") {
  const b = await SyncFolder.join(db, { meshId, mass, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner, fetch: (s) => ref.a!.localChunk(s) });
  keep.push(b);
  ref.b = b;
  await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
  await b.receive(a.replica.records(), a.replica.stubs());
  await b.sync();
  // keep only b: close a, so the snapshot holds what one replica holds
  await a.close();
  ref.a = undefined;
  a = undefined;
}
globalThis.gc?.();
const heap = process.memoryUsage().heapUsed;
const file = writeHeapSnapshot(join(root, "h.heapsnapshot"));
const snap = JSON.parse(readFileSync(file, "utf8"));
const f = snap.snapshot.meta.node_fields as string[];
const types = snap.snapshot.meta.node_types[0] as string[];
const [iType, iName, iSize] = ["type", "name", "self_size"].map((x) => f.indexOf(x));
const nodes = snap.nodes as number[];
const strings = snap.strings as string[];
const by = new Map<string, { n: number; bytes: number }>();
for (let i = 0; i < nodes.length; i += f.length) {
  const t = types[nodes[i + iType]!]!;
  const name = t === "object" || t === "native" ? strings[nodes[i + iName]!]! : `(${t})`;
  const e = by.get(name) ?? { n: 0, bytes: 0 };
  e.n++;
  e.bytes += nodes[i + iSize]!;
  by.set(name, e);
}
console.log(`replica ${which}, ${N} files: heapUsed ${(heap / 1048576).toFixed(1)} MB, ${(heap / N / 1024).toFixed(1)} KB per file`);
if (process.env.HEAP_JSON) writeFileSync(process.env.HEAP_JSON, JSON.stringify([...by]));
for (const [k, v] of [...by].sort((x, y) => y[1].bytes - x[1].bytes).slice(0, 22)) console.log(`${(v.bytes / 1048576).toFixed(1).padStart(7)} MB ${String(v.n).padStart(9)}  ${(v.bytes / N).toFixed(0).padStart(6)} B/file  ${k.slice(0, 60)}`);
// strings by length, with a sample of each kind (what the per-record keys are)
const iId = f.indexOf("id");
void iId;
const lens = new Map<number, { n: number; sample: string }>();
for (let i = 0; i < nodes.length; i += f.length) {
  if (types[nodes[i + iType]!] !== "string") continue;
  const str = strings[nodes[i + iName]!]!;
  const e = lens.get(str.length) ?? { n: 0, sample: str };
  e.n++;
  lens.set(str.length, e);
}
for (const [len, v] of [...lens].sort((x, y) => y[1].n * y[0] - x[1].n * x[0]).slice(0, 10)) console.log(`string len ${len}: ${v.n} (${((v.n * (len + 16)) / 1048576).toFixed(1)} MB)  e.g. ${v.sample.slice(0, 90)}`);
rmSync(root, { recursive: true, force: true });
