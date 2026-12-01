// 0.6.3: meeting a member again, a link also tells it to pull - so what was recorded while the two were apart goes at
// once, even when the other side never saw this one leave (its connection was replaced, not lost: a laptop that changed
// network). Before, the record waited for the other side's next full pass.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RIGHTS } from "../src/record.js";
import { SyncFolder } from "../src/disk/folder.js";
import { linkFolder } from "../src/net/transport.js";

const tmp = () => fsp.mkdtemp(join(tmpdir(), "hsync-meet-"));
const read = (d: string, p: string) => fsp.readFile(join(d, p), "utf8").catch(() => undefined);
const until = async (what: string, ok: () => Promise<boolean> | boolean, ms = 10_000) => {
  const t0 = Date.now();
  while (!(await ok())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

/** An in-process mesh where the test decides who sees whom - one way too (bodies go through JSON, as on the wire). */
function hub() {
  const nodes = new Map<string, { sees: Set<string>; handlers: Map<string, (m: { dev: string }, b: unknown) => unknown> }>();
  const mesh = (dev: string) => {
    const node = { sees: new Set<string>(), handlers: new Map<string, (m: { dev: string }, b: unknown) => unknown>() };
    nodes.set(dev, node);
    return {
      id: "fake-mesh",
      dev,
      members: () => [...node.sees].map((d) => ({ dev: d })),
      serve: (method: string, _check: unknown, fn: (m: { dev: string }, b: unknown) => unknown) => void node.handlers.set(method, fn),
      call: async (target: string, method: string, body?: unknown) => {
        const there = nodes.get(target);
        if (!node.sees.has(target) || !there?.sees.has(dev)) throw new Error("gone");
        const fn = there.handlers.get(method);
        if (!fn) throw new Error("no_method");
        return JSON.parse(JSON.stringify(await fn({ dev }, JSON.parse(JSON.stringify(body ?? null)))));
      },
    };
  };
  return {
    mesh,
    see: (a: string, b: string) => nodes.get(a)!.sees.add(b),
    lose: (a: string, b: string) => nodes.get(a)!.sees.delete(b),
  };
}

test("meet 0.6.3: what was recorded while apart goes to a member that never saw this one leave", async () => {
  const h = hub();
  const meshId = new TextEncoder().encode("fake-mesh");
  const [dl, dd] = [await tmp(), await tmp()];
  const desk = await SyncFolder.create(dd, { meshId });
  const lap = await SyncFolder.join(dl, { meshId, folderId: desk.replica.folder.folderId, owner: desk.replica.folder.owner });
  desk.replica.grant(lap.replica.principal, RIGHTS.read | RIGHTS.write);
  await desk.persist();
  const [md, ml] = [h.mesh("D"), h.mesh("L")];
  for (const [a, b] of [
    ["D", "L"],
    ["L", "D"],
  ] as const)
    h.see(a, b);
  // no polling to speak of and no periodic pass: only meetings and pokes move data here
  const links = [linkFolder(desk, md, { pollMs: 200 }), linkFolder(lap, ml, { pollMs: 200 })];
  try {
    await until("the first meeting", () => links[0]!.peers().length === 1 && links[1]!.peers().length === 1);
    await new Promise((r) => setTimeout(r, 1500));
    // the laptop changes network: it loses the desktop for a moment; the desktop never notices (its connection to the
    // laptop is replaced, not lost) - and while apart the laptop writes a note
    h.lose("L", "D");
    await until("the laptop alone", () => links[1]!.peers().length === 0);
    // long enough for the laptop link to see the desktop gone (a real mesh tells at once; this one is polled)
    await new Promise((r) => setTimeout(r, 600));
    await fsp.writeFile(join(dl, "from the cafe.md"), "written while apart");
    await links[1]!.syncNow();
    await lap.persist();
    assert.equal(await read(dd, "from the cafe.md"), undefined, "nothing went while apart");
    // back: the laptop meets the desktop again, pulls - and tells it to pull too
    h.see("L", "D");
    await until("the desktop has the note from while apart", async () => (await read(dd, "from the cafe.md")) === "written while apart", 8000);
  } finally {
    for (const l of links) l.stop();
    await desk.close();
    await lap.close();
  }
});
