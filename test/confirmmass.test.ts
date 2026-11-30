// 0.6.1: a mass change confirmed for one pass (an app's "yes, I deleted these" button), not for the folder's life.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncFolder } from "../src/disk/folder.js";

test("0.6.1 confirmMass for one pass: the stop, the confirmed pass, the stop again", async () => {
  const d = await fsp.mkdtemp(join(tmpdir(), "hsync-mass-"));
  const f = await SyncFolder.create(d, { meshId: new TextEncoder().encode("mass"), mass: { ratio: 0.5, min: 3 } });
  for (let i = 0; i < 10; i++) await fsp.writeFile(join(d, `n${i}.md`), `note ${i}`);
  await f.sync();
  for (let i = 0; i < 6; i++) await fsp.rm(join(d, `n${i}.md`));
  await assert.rejects(f.sync(), (e: { code?: string }) => e.code === "mass_change", "6 of 10 deleted: paused");
  assert.equal(f.replica.view().size, 10, "nothing recorded");
  const r = await f.sync({ confirmMass: true });
  assert.equal(r.recorded.length, 6, "the confirmed pass records the deletes");
  assert.equal(f.replica.view().size, 4);
  for (let i = 6; i < 10; i++) await fsp.rm(join(d, `n${i}.md`));
  await fsp.writeFile(join(d, "keep.md"), "k");
  await assert.rejects(f.sync(), (e: { code?: string }) => e.code === "mass_change", "the next mass change pauses again");
  await f.close();
});
