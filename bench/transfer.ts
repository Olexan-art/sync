// How fast a large file reaches another replica over a slow or a far link, and how long a small edit waits behind it:
// two replicas over a real hromada mesh in one process, with a delay and a shared bandwidth put on every call.
//   node --import tsx bench/transfer.ts [megabytes=20] [round trip ms=100] [bytes a second in MB/s, 0 = no limit]
import * as fsp from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMesh, joinMesh } from "hromada/mesh";
import { linkFolder, RIGHTS, SyncFolder, type MeshLike } from "../src/index.js";

const [mb = 20, rtt = 100, bw = 0] = process.argv.slice(2).map(Number);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `mesh` seen through a link with a round trip and a bandwidth all answers share. */
function far(mesh: MeshLike): MeshLike {
  let free = 0; // when the shared link has sent everything asked so far
  return new Proxy(mesh, {
    get(t, k) {
      if (k !== "call") {
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      }
      return async (...a: Parameters<MeshLike["call"]>) => {
        await sleep(rtt / 2);
        const r = await t.call(...a);
        const bytes = JSON.stringify(r ?? null).length;
        const now = performance.now();
        free = Math.max(free, now) + (bw ? bytes / (bw * 1000) : 0);
        await sleep(free - now + rtt / 2);
        return r;
      };
    },
  });
}

const root = await fsp.mkdtemp(join(tmpdir(), "hsync-bench-"));
const dir = async (n: string) => (await fsp.mkdir(join(root, n)), join(root, n));
const m1 = await createMesh({ dir: join(root, "m1"), name: "one" });
const m2 = await joinMesh(m1.createInvite(), { dir: join(root, "m2"), name: "two" });
while (!m1.member("two")) await sleep(20);
const meshId = new TextEncoder().encode(m1.id);
const [da, db] = [await dir("a"), await dir("b")];
const a = await SyncFolder.create(da, { meshId });
const b = await SyncFolder.join(db, { meshId, folderId: a.replica.folder.folderId, owner: a.replica.folder.owner });
await a.grant(b.replica.principal, RIGHTS.read | RIGHTS.write);
const la = linkFolder(a, far(m1), { pollMs: 200 });
const lb = linkFolder(b, far(m2), { pollMs: 200 });
await la.syncNow();
await lb.syncNow();
const arrives = async (p: string) => {
  while (!(await fsp.stat(join(db, p)).then(() => true, () => false))) await sleep(10);
};
await fsp.writeFile(join(da, "big.bin"), randomBytes(mb * 1e6));
const t0 = performance.now();
await la.syncNow();
const big = arrives("big.bin").then(() => performance.now() - t0);
await sleep(1500);
await fsp.writeFile(join(da, "small.md"), "a small edit");
const t1 = performance.now();
await la.syncNow();
await arrives("small.md");
const small = performance.now() - t1;
const ms = await big;
console.log(`${mb} MB, round trip ${rtt} ms, ${bw ? `${bw} MB/s` : "no bandwidth limit"}: big file ${(ms / 1000).toFixed(1)} s (${(mb / (ms / 1000)).toFixed(1)} MB/s), a small edit made meanwhile ${(small / 1000).toFixed(1)} s`);
la.stop();
lb.stop();
await a.close();
await b.close();
await m2.stop();
await m1.stop();
await fsp.rm(root, { recursive: true, force: true });
