// Every file system call the disk layer makes goes through DiskFs, so tests can make any of them fail (a full disk, a
// busy file, a crash between two steps) and the code above shows what happens then.
import * as fsp from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { dirname } from "node:path";

export interface DiskFs {
  readFile(p: string): Promise<Uint8Array>;
  /** Writes a whole file durably: a temporary file, fsync, rename over the target, fsync of the folder. `mode` (0.7):
   * its permission bits, from its first byte on (Windows has none). */
  writeDurable(p: string, data: Uint8Array, mode?: number): Promise<void>;
  appendDurable(p: string, data: Uint8Array): Promise<void>;
  truncate(p: string, len: number): Promise<void>;
  mkdir(p: string, mode?: number): Promise<void>;
  readdir(p: string): Promise<Dirent[]>;
  lstat(p: string): Promise<Stats>;
  rename(from: string, to: string): Promise<void>;
  /** 0.7: `rename` that never replaces: EEXIST when something stands at `to`. Without it, a look and a `rename`. */
  renameNew?(from: string, to: string): Promise<void>;
  rm(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
  realpath(p: string): Promise<string>;
  /** Opens a file for reading in pieces. */
  openRead(p: string): Promise<{ read(buf: Uint8Array, at: number): Promise<number>; stat(): Promise<Stats>; close(): Promise<void> }>;
  /** Writes a new file from pieces and fsyncs it (it must not exist). */
  writeNew(p: string, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void>;
  /** 0.7: goes on with a file `writeNew` left unfinished: keeps its first `keep` bytes, writes the pieces after them and
   * fsyncs it. Without it, such a file is written again from its start. */
  writeOn?(p: string, keep: number, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void>;
  /** Makes a folder's entries durable (a no-op where the platform cannot). */
  syncDir(p: string): Promise<void>;
  /** Sets a file's permission bits (the executable bit; a no-op on Windows). */
  chmod(p: string, mode: number): Promise<void>;
  /** Creates a file only if it does not exist yet (a lock); false when it does. */
  createExclusive(p: string, data: Uint8Array): Promise<boolean>;
}

/** Windows: an antivirus or the indexer holds a file for a moment and rename fails with EPERM, EBUSY or EACCES; a few
 * short tries get through. */
export async function withRetry<T>(fn: () => Promise<T>, tries = 6): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i + 1 >= tries || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw e;
      await new Promise((r) => setTimeout(r, 10 * 2 ** i));
    }
  }
}
let tmpCount = 0;

async function writePieces(fh: fsp.FileHandle, at: number, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>) {
  for await (const b of pieces) {
    let off = 0;
    while (off < b.length) {
      const { bytesWritten } = await fh.write(b, off, b.length - off, at);
      if (bytesWritten === 0) throw Object.assign(new Error("no progress writing"), { code: "EIO" });
      off += bytesWritten;
      at += bytesWritten;
    }
  }
  await fh.sync();
}

export const nodeFs: DiskFs = {
  readFile: (p) => fsp.readFile(p),
  async writeDurable(p, data, mode) {
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${tmpCount++}`;
    const fh = await fsp.open(tmp, "w", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await withRetry(() => fsp.rename(tmp, p));
    await nodeFs.syncDir(dirname(p));
  },
  async appendDurable(p, data) {
    const fh = await fsp.open(p, "a");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
  truncate: (p, len) => fsp.truncate(p, len),
  mkdir: async (p, mode) => {
    await fsp.mkdir(p, { recursive: true, ...(mode !== undefined ? { mode } : {}) });
  },
  readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
  lstat: (p) => fsp.lstat(p),
  rename: (a, b) => withRetry(() => fsp.rename(a, b)),
  async renameNew(from, to) {
    try {
      // a second name is made only where there is none: the one step no other program can come between
      await withRetry(() => fsp.link(from, to));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST" || code === "ENOENT") throw e;
      // a disk without hard links (FAT, some network ones)
      if (await fsp.lstat(to).then(() => true, () => false)) throw Object.assign(new Error(`${to} is there`), { code: "EEXIST" });
      return nodeFs.rename(from, to);
    }
    await withRetry(() => fsp.unlink(from)).catch(() => {}); // cleared later: a part is never written to while it has two names
  },
  rm: (p) => fsp.rm(p, { force: true }),
  rmdir: (p) => fsp.rmdir(p),
  realpath: (p) => fsp.realpath(p),
  async openRead(p) {
    const fh = await fsp.open(p, "r");
    return {
      read: async (buf, at) => (await fh.read(buf, 0, buf.length, at)).bytesRead,
      stat: () => fh.stat(),
      close: () => fh.close(),
    };
  },
  async writeNew(p, pieces) {
    const fh = await fsp.open(p, "wx");
    try {
      await writePieces(fh, 0, pieces);
    } finally {
      await fh.close();
    }
  },
  async writeOn(p, keep, pieces) {
    const fh = await fsp.open(p, "r+");
    try {
      await fh.truncate(keep);
      await writePieces(fh, keep, pieces);
    } finally {
      await fh.close();
    }
  },
  async syncDir(p) {
    try {
      const fh = await fsp.open(p, "r");
      try {
        await fh.sync();
      } finally {
        await fh.close();
      }
    } catch {
      // Windows cannot open or fsync a folder: NTFS makes the rename durable with the file's own flush
    }
  },
  async chmod(p, mode) {
    if (process.platform !== "win32") await fsp.chmod(p, mode);
  },
  async createExclusive(p, data) {
    try {
      const fh = await fsp.open(p, "wx");
      try {
        await fh.writeFile(data);
      } finally {
        await fh.close();
      }
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  },
};
