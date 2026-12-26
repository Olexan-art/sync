// 0.7: the trash is cleaned (PLAN.md 12). It deletes a person's files, so it deletes only what it is sure of: an item
// sync itself put in the trash, still under the trash folder with no link on the way, and old by a clock that can be
// believed. Whatever is in doubt stays.
import { join, sep } from "node:path";
import type { DiskFs } from "./fs.js";
import { TRASH_DIR } from "./paths.js";

const DAY = 86_400_000;
/** How long a replaced or deleted file stays in the trash. */
export const TRASH_KEEP_MS = 30 * DAY;
/** An item found old is deleted by a check at least this much later, which finds it old again: a clock wrong for a
 * moment (before it was set from the network) deletes nothing. */
export const TRASH_SURE_MS = DAY;
/** No item is from before sync existed: such a time is a clock that was not set. */
const FIRST_DAY = Date.UTC(2026, 0, 1);

export interface TrashItem {
  trash: string;
  path: string;
  sha256?: string;
  chunks: [number, string][];
  time: number;
  /** 0.7: counted from here instead of `time`, when the clock was wrong when the file went to the trash. */
  from?: number;
  /** 0.7: when a check first found it old. */
  old?: number;
}

/** The time as this run of the program can vouch for it: the clock when it started plus the time it has run. A clock set
 * ahead meanwhile makes nothing older; one set back is believed. */
export class SteadyClock {
  private readonly wall: () => number;
  private readonly run: () => number;
  private readonly start: number;
  private ahead = 0;
  constructor(wall: () => number = Date.now, run: () => number = () => performance.now()) {
    this.wall = wall;
    this.run = run;
    this.start = wall() - run();
  }
  now(): number {
    return Math.min(this.wall(), this.start + this.run());
  }
  /** Time that only goes forward (for measuring what an item has been here). */
  ran(): number {
    return this.run();
  }
  /** Whether the clock was set ahead (over an hour) since this was last asked: then the time it says now, else
   * undefined. A computer that slept may look the same. */
  jumped(): number | undefined {
    const ahead = this.wall() - (this.start + this.run());
    if (ahead < this.ahead) this.ahead = ahead; // set back: setting it right again is a jump too
    if (ahead - this.ahead <= 3_600_000) return undefined;
    this.ahead = ahead;
    return this.wall();
  }
}

/** Whether `t` may be deleted now; notes on the item what the next check needs. `mtimeMs`: the file's own, now. */
export function tooOld(t: TrashItem, mtimeMs: number, now: number, keepMs: number): boolean {
  if (!(t.time >= FIRST_DAY) && t.from === undefined) t.from = now;
  // written to while in the trash: someone uses it there
  const since = Math.max(t.time >= FIRST_DAY ? t.time : 0, t.from ?? 0, mtimeMs <= now ? mtimeMs : 0);
  if (now < FIRST_DAY || !(now - since > keepMs)) {
    delete t.old;
    return false;
  }
  if (t.old === undefined || !(t.old <= now)) {
    t.old = now;
    return false;
  }
  return now - t.old >= TRASH_SURE_MS;
}

/** The parts of an item's path below the root, or undefined when it is not a path to something in the trash. */
function segments(rel: unknown, platform: NodeJS.Platform): string[] | undefined {
  if (typeof rel !== "string") return undefined;
  const segs = rel.split("/");
  // .hromada-trash / day / something
  if (segs.length < 3 || segs[0] !== TRASH_DIR) return undefined;
  if (segs.some((s) => s === "" || s === "." || s === ".." || s.includes("\0") || (platform === "win32" && /[\\:]/.test(s)))) return undefined;
  return segs;
}

/** The modification time of the file an item names; "gone" when there is none; undefined when it is not plainly a file
 * inside the trash folder (a link or a junction on the way, another kind of thing in its place) or cannot be looked at. */
export async function inTrash(fs: DiskFs, root: string, rel: unknown, platform: NodeJS.Platform): Promise<number | "gone" | undefined> {
  const segs = segments(rel, platform);
  if (!segs) return undefined;
  try {
    let at = root;
    for (const s of segs.slice(0, -1)) {
      at = join(at, s);
      const st = await fs.lstat(at);
      if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    }
    // and by the real path too, whatever kind of link the system has
    const trash = join(await fs.realpath(root), TRASH_DIR).toLowerCase();
    const real = (await fs.realpath(at)).toLowerCase();
    if (!real.startsWith(trash + sep)) return undefined;
    const st = await fs.lstat(join(root, ...segs));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : undefined;
  }
}

/** Deletes a file `inTrash` vouched for, and the folders in the trash it leaves empty. False when it could not. */
export async function removeFromTrash(fs: DiskFs, root: string, rel: string): Promise<boolean> {
  try {
    await fs.rm(join(root, rel));
  } catch {
    return false; // held by another program: the next check
  }
  const segs = rel.split("/");
  for (let n = segs.length - 1; n >= 2; n--) {
    try {
      await fs.rmdir(join(root, ...segs.slice(0, n))); // refuses a folder with anything in it
    } catch {
      break;
    }
  }
  return true;
}
