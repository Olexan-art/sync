// 0.7: the replica key can be read by this user only.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SyncFolder } from "../src/disk/folder.js";
import { nodeFs } from "../src/disk/fs.js";

const meshId = new TextEncoder().encode("key-07");
const posix = process.platform !== "win32";
const bits = async (p: string) => (await fsp.stat(p)).mode & 0o777;

test("0.7 key: written for this user only, from its first byte on; a loose one is tightened when the folder opens", async () => {
  for (const stateDir of [undefined, join(await fsp.mkdtemp(join(tmpdir(), "hsync-key-")), "apps", "state")]) {
    const dir = await fsp.mkdtemp(join(tmpdir(), "hsync-key-"));
    const o = { meshId, ...(stateDir ? { stateDir } : {}) };
    const state = stateDir ?? join(dir, ".hromada");
    const asked: (number | undefined)[] = [];
    const fs = { ...nodeFs, writeDurable: (p: string, d: Uint8Array, mode?: number) => {
      if (p.endsWith("key")) asked.push(mode);
      return nodeFs.writeDurable(p, d, mode);
    } };
    const f = await SyncFolder.create(dir, { ...o, fs });
    const id = f.replica.principal;
    await f.close();
    assert.deepEqual(asked, [0o600]);
    if (posix) {
      assert.equal(await bits(join(state, "key")), 0o600);
      assert.equal(await bits(state), 0o700);
      await fsp.chmod(join(state, "key"), 0o644); // as 0.6 wrote it
      await fsp.chmod(state, 0o755);
    }
    const g = await SyncFolder.open(dir, o);
    assert.equal(g.replica.principal, id);
    await g.close();
    if (posix) {
      assert.equal(await bits(join(state, "key")), 0o600);
      assert.equal(await bits(state), 0o755, "a folder that is there keeps its permissions");
    }
  }
});

test("0.7 key: a disk that takes no permissions opens all the same", async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), "hsync-key-"));
  await (await SyncFolder.create(dir, { meshId })).close();
  const fs = { ...nodeFs, chmod: async () => Promise.reject(Object.assign(new Error("not permitted"), { code: "EPERM" })) };
  await (await SyncFolder.open(dir, { meshId, fs })).close();
});
