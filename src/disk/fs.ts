// Every file system call the disk layer makes goes through DiskFs, so tests can make any of them fail (a full disk, a
// busy file, a crash between two steps) and the code above shows what happens then.
import * as fsp from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { dirname } from "node:path";

export interface DiskFs {
  readFile(p: string): Promise<Uint8Array>;
  /** Writes a whole file durably: a temporary file, fsync, rename over the target, fsync of the folder. */
  writeDurable(p: string, data: Uint8Array): Promise<void>;
  appendDurable(p: string, data: Uint8Array): Promise<void>;
  truncate(p: string, len: number): Promise<void>;
  mkdir(p: string): Promise<void>;
  readdir(p: string): Promise<Dirent[]>;
  lstat(p: string): Promise<Stats>;
  rename(from: string, to: string): Promise<void>;
  rm(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
  realpath(p: string): Promise<string>;
  /** Opens a file for reading in pieces. */
  openRead(p: string): Promise<{ read(buf: Uint8Array, at: number): Promise<number>; stat(): Promise<Stats>; close(): Promise<void> }>;
  /** Writes a new file from pieces and fsyncs it (it must not exist). */
  writeNew(p: string, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void>;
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

export const nodeFs: DiskFs = {
  readFile: (p) => fsp.readFile(p),
  async writeDurable(p, data) {
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}-${tmpCount++}`;
    const fh = await fsp.open(tmp, "w");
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
  mkdir: async (p) => {
    await fsp.mkdir(p, { recursive: true });
  },
  readdir: (p) => fsp.readdir(p, { withFileTypes: true }),
  lstat: (p) => fsp.lstat(p),
  rename: (a, b) => withRetry(() => fsp.rename(a, b)),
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
      for await (const b of pieces) {
        let off = 0;
        while (off < b.length) {
          const { bytesWritten } = await fh.write(b, off, b.length - off);
          if (bytesWritten === 0) throw Object.assign(new Error("no progress writing"), { code: "EIO" });
          off += bytesWritten;
        }
      }
      await fh.sync();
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
