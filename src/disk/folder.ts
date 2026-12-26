// A replica on a real folder (stage 0.3, PLAN.md 8): a scan that turns what changed on disk into records, and an apply
// that turns the folder's state into files - through a journal, a trash and atomic renames, so a crash, a full disk or
// a file edited at the wrong moment never costs a version. Blocks come from the folder, the trash, or `fetch` (the
// transport, stage 0.4).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Stats } from "node:fs";
import { cdcCut } from "@hromada/recpack/archive";
import { fromHex, hex, key32, internHex } from "../enc.js";
import { replicaKey } from "../batch.js";
import { checkPath, type Ref } from "../record.js";
import { Replica, SyncError } from "../replica.js";
import type { Entry } from "../state.js";
import { merge } from "../vector.js";
import { nodeFs, type DiskFs } from "./fs.js";
import { Ignore, ownPath } from "./ignore.js";
import { appendLog, encodeItem, readLog, type LogItem } from "./log.js";
import { PART_SUFFIX, STATE_DIR, TRASH_DIR, cannotCreate, caseKey, parents, reserved } from "./paths.js";
import { signLimits, verifyLimits, type FolderLimits, type SignedLimits } from "./limits.js";
import { SteadyClock, TRASH_KEEP_MS, inTrash, removeFromTrash, tooOld, type TrashItem } from "./trash.js";
import { Window } from "./window.js";

/** Chunk sizes: 16 / 64 / 256 KiB around content-defined cuts (recpack's FastCDC), as hromada's drop. */
export const CHUNKING = { min: 16 * 1024, avg: 64 * 1024, max: 256 * 1024 };

type HexRef = [string, string, number];
/** What a path held on disk the last time it was in step with the folder's state, and the version that was. */
export interface DiskEntry {
  type: "file" | "dir";
  size: number;
  mtimeMs: number;
  /** ctime changes with every write and cannot be set back (utimes sets mtime only): a rewrite of the same size and
   * mtime is still seen. */
  ctimeMs?: number;
  ino: number;
  exec: boolean;
  sha256?: string;
  chunks: [number, string][];
  /** The vector of the version this content is (what a local edit of it builds on). */
  vector: HexRef[];
  /** 0.6.5: the name on this disk, from the root, when it is not the folder's path letter for letter: the same name in
   * another Unicode form (a zip made on macOS writes "й" as two characters). */
  real?: string;
}

/** PLAN.md 4: this replica's own policy. `both`: its changes are announced and the others' applied; `send`: its changes
 * are announced, the others' never written here (`override()` makes its own the newest); `receive`: its changes stay
 * here, unannounced, and the others' are applied (`revert()` gives the local ones up for the network's). */
export type FolderMode = "both" | "send" | "receive";

export interface FolderOptions {
  meshId: Uint8Array;
  /** This replica's mode (default `both`); can be changed with `setMode`. */
  mode?: FolderMode;
  /** Where sync keeps this replica's own state (key, record log, index, journal, lock, marker): by default
   * `<root>/.hromada`. Elsewhere - another disk, an app's data folder - the folder holds no state files of sync; the
   * trash and the files being received stay in the folder (a rename never crosses disks). Since the marker is then not
   * on the folder's disk, the folder is checked by its path and identity instead: a folder that is gone, or another one
   * at its path (an unmounted disk's empty mount point), pauses with `root_changed`, never looks like every file was
   * deleted. A state folder inside the synced folder is never synced and never written from a record. */
  stateDir?: string;
  /** With `stateDir`: the folder at the path really was replaced (restored, recreated) - take it as a copy, with a new
   * replica identity, instead of pausing. */
  confirmRoot?: boolean;
  /** 0.6.1: a file the network replaces again within this long (ms) of the version already kept in the trash for its
   * path keeps only that first version: the in-between ones of someone typing on another computer are not kept. Off by
   * default (0): every replaced version is kept, as the guarantee says; an editor app may turn it on (60 000). */
  trashBurstMs?: number;
  /** 0.7: how long a replaced or deleted file stays in the trash (ms, default 30 days), before a cleaning deletes it;
   * `Infinity` keeps everything. */
  trashKeepMs?: number;
  /**
   * 0.6.2: paths held for now - an app that keeps a file in step another way for a while (two editors joined live) holds
   * it: a held path's local changes are not recorded and the network's versions are not written to it; both wait in
   * place and go on at the first pass after it is released (`skipped` says "held"). Asked again on every pass.
   */
  hold?: (path: string) => boolean;
  /** Gets a chunk from elsewhere (the transport) when neither the folder nor the trash has it. */
  fetch?: (sha256: Uint8Array) => Promise<Uint8Array | undefined>;
  fs?: DiskFs;
  platform?: NodeJS.Platform;
  /** Pause when more than `ratio` of the synced files (and more than `min`) were deleted, or changed, in one scan. */
  mass?: { ratio: number; min: number };
  /** Go on with a mass change anyway (the person confirmed it). */
  confirmMass?: boolean;
  /** 0.6.4, joining: the limits the folder's owner signed (from the invitation); checked against the owner, then kept. */
  limits?: SignedLimits;
  /**
   * 0.6.4: asked before the network's changes are written here, with what a pass would do: false (or a promise of
   * false) leaves them all unwritten this pass (`skipped` says "paused"), to be asked again on the next one. For a
   * receiving app's own guard: a mass deletion from another device, more than its quota.
   */
  beforeApply?: (plan: ApplyPlan) => boolean | Promise<boolean>;
  random?: (n: number) => Uint8Array;
}

/** 0.6.4: what writing the network's changes here would do (FolderOptions.beforeApply). */
export interface ApplyPlan {
  /** Files that would be moved to the sync trash (deleted, or replaced by a folder), and their paths. */
  deletes: number;
  deleted: string[];
  /** Files that would be written (new or replaced), and their bytes. */
  writes: number;
  bytes: number;
}

export interface SyncReport {
  recorded: string[];
  applied: string[];
  trashed: string[];
  /** `retry` (0.6.5): only for now - the file could not be read or replaced at that moment; a watcher tries it again. */
  skipped: { path: string; reason: string; retry?: true }[];
  /** 0.6.5, at an owner: replicas whose `until` passed, now revoked by a signed record. */
  expired?: string[];
}

export interface Marker {
  v: 1;
  folderId: string;
  meshId: string;
  owner: string;
  root: { dev: number; ino: number };
  /** With `stateDir` outside the default: the synced folder's real path. */
  rootPath?: string;
  /** 0.6.4: the limits the genesis owner signed for the folder. */
  limits?: SignedLimits;
}

/** 0.7: a large file on its way: its bytes come while passes go on, and a pass puts it in place when it is whole. */
interface Download {
  path: string;
  want: string;
  v: Entry;
  /** Where its bytes are gathered; named after the path and the version, so a later run goes on with it. */
  part: string;
  /** Set once the part is whole and checked: its stat then. */
  done?: Stats;
  /** Ends it (the reason: another version is wanted, or none; the folder closes). */
  stop(): void;
  stopped: boolean;
  /** When nothing writes to its part any more, however it went. (A pass may wait for this; for `finished` it may not:
   * that waits for a pass.) */
  gathered: Promise<unknown>;
  /** When it is in place, or has failed: what the pass that placed it did, or why it failed. */
  finished: Promise<SyncReport>;
}
/** The large files a pass left on their way, by its report. */
const comingOf = new WeakMap<SyncReport, Set<Download>>();
interface JournalBegin {
  id: string;
  op: "replace" | "trash";
  target: string;
  part?: string;
  trash?: string;
  sha256?: string;
  /** 0.6.6: what the trash list gets (the file's path, hash and time): a crash before the list is written loses no item. */
  item?: { path: string; sha256?: string; time: number };
}

/** From this many bytes to be fetched on, a file comes beside the passes, not inside one. */
const LARGE = 1024 * 1024;
/** How many large files come at once. */
const PARALLEL_LARGE = 3;
/** How often the trash is looked through while the program runs. */
const TIDY_MS = 6 * 3600_000;
/** A part no file waits for is deleted when nothing wrote to it for this long. */
const PART_STALE_MS = 86_400_000;
const PART_NAME = /^\.([0-9a-f]{16})(?:-[0-9a-f]{16})?\.hromada\.part$/;
const emptyReport = (): SyncReport => ({ recorded: [], applied: [], trashed: [], skipped: [] });
/** Two passes' reports as one, with what either left on its way. */
export function mergeReports(a: SyncReport, b: SyncReport): SyncReport {
  const m: SyncReport = { recorded: [...a.recorded, ...b.recorded], applied: [...a.applied, ...b.applied], trashed: [...a.trashed, ...b.trashed], skipped: [...a.skipped, ...b.skipped], ...(a.expired || b.expired ? { expired: [...(a.expired ?? []), ...(b.expired ?? [])] } : {}) };
  const coming = new Set([...(comingOf.get(a) ?? []), ...(comingOf.get(b) ?? [])]);
  if (coming.size) comingOf.set(m, coming);
  return m;
}
/** The replica key and the folder of the state are this user's alone (0.7). */
const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;

const stateOf = (root: string, o: { stateDir?: string }) => (o.stateDir ? resolve(o.stateDir) : join(root, STATE_DIR));
const STATE = (dir: string, f: string) => join(dir, f);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
const toHexRefs = (v: readonly Ref[]): HexRef[] => v.map((r) => [internHex(hex(r.replicaId)), internHex(hex(r.epoch)), r.counter]);
/** The chunk list of a file, sharing the file's own hash string when it is one chunk (most files). */
const chunkList = (chunks: [number, string][], sha256: string): [number, string][] => (chunks.length === 1 && chunks[0]![1] === sha256 ? [[chunks[0]![0], sha256]] : chunks);
const fromHexRefs = (v: readonly HexRef[]): Ref[] => v.map(([a, b, c]) => ({ replicaId: fromHex(a), epoch: fromHex(b), counter: c }));
const keyOf = (e: { type: "file" | "dir"; size?: number; exec?: boolean; sha256?: string | Uint8Array } | undefined): string => {
  if (!e) return "none";
  if (e.type === "dir") return "dir";
  // 0.6.4: a file over the folder's limit is not hashed (it is never recorded): it differs from anything hashed
  const s = e.sha256 === undefined ? "unhashed" : typeof e.sha256 === "string" ? e.sha256 : hex(e.sha256);
  return `file:${e.size ?? 0}:${e.exec ? 1 : 0}:${s}`;
};
/** What a record says of a file or folder on disk. */
const contentOf = (d: DiskEntry) => (d.type === "dir" ? { type: "dir" as const, mtime: Math.floor(d.mtimeMs) } : { type: "file" as const, size: d.size, mtime: Math.floor(d.mtimeMs), sha256: fromHex(d.sha256!), chunks: d.chunks.map(([len, sha]) => ({ len, sha: fromHex(sha) })), ...(d.exec ? { exec: true } : {}) });
const sameStat = (a: Stats, b: { size: number; mtimeMs: number; ino: number; ctimeMs?: number }) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && (b.ctimeMs === undefined || a.ctimeMs === b.ctimeMs);
const depth = (p: string) => p.split("/").length;
/** The entry `e` of path `p`, whose name on this disk is `rel`. */
const named = (e: DiskEntry, p: string, rel: string): DiskEntry => {
  if (e.real === (rel === p ? undefined : rel)) return e;
  const { real: _, ...rest } = e;
  return rel === p ? rest : { ...rest, real: rel };
};
/** A file or folder that is there but cannot be read now: another program holds it, or no permission. */
const unreadable = (e: unknown) => ["EBUSY", "EPERM", "EACCES"].includes((e as NodeJS.ErrnoException)?.code ?? "");
const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");
// biome-ignore lint/suspicious/noControlCharactersInRegex: every ASCII character, the control ones too
const isAscii = (s: string) => /^[\x00-\x7f]*$/.test(s);

export class SyncFolder {
  readonly replica: Replica;
  private index = new DirtyMap<string, DiskEntry>();
  private trash: TrashItem[] = [];
  private written = new Set<string>();
  private ignore = new Ignore();
  private caseInsensitive = false;
  /** A scan's results that could not be hashed calmly (a file being written): left for the next scan. */
  private constructor(
    readonly root: string,
    private readonly o: FolderOptions,
    private readonly fs: DiskFs,
    readonly marker: Marker,
    replica: Replica,
    readonly copied: boolean,
  ) {
    this.replica = replica;
    this.stateDir = stateOf(root, o);
  }
  /** Where this replica's state lives (`<root>/.hromada` unless `stateDir` says otherwise). */
  readonly stateDir: string;
  private ownRel: string[] = [];
  /** Sync's own paths here: the reserved names, and the state folder when it lies inside the folder. */
  private own(p: string): boolean {
    return reserved(p) || ownPath(p, this.ownRel);
  }
  private async loadIgnore(): Promise<Ignore> {
    const ig = new Ignore(await this.text(".hromada-ignore"), await this.textAt(STATE(this.stateDir, "ignore.local")));
    ig.own = this.ownRel;
    return ig;
  }

  // ---------- opening ----------

  /** Makes `root` (an existing folder) a new synced folder owned by this replica. */
  static async create(root: string, o: FolderOptions & { folderId?: Uint8Array }): Promise<SyncFolder> {
    const key = replicaKey();
    return SyncFolder.init(root, o, o.folderId ?? new Uint8Array(createHash("sha256").update(key.seed).update("folder").digest().subarray(0, 16)), hex(key.replicaId), key.seed);
  }

  /** Makes `root` a replica of an existing folder (its id and owner come with the invitation). */
  static async join(root: string, o: FolderOptions & { folderId: Uint8Array; owner: string }): Promise<SyncFolder> {
    return SyncFolder.init(root, o, o.folderId, o.owner, replicaKey().seed);
  }

  private static async init(root: string, o: FolderOptions, folderId: Uint8Array, owner: string, seed: Uint8Array): Promise<SyncFolder> {
    const fs = o.fs ?? nodeFs;
    const st = await fs.lstat(root);
    if (!st.isDirectory()) throw new SyncError("not_a_folder", root);
    const sd = stateOf(root, o);
    try {
      await fs.lstat(STATE(sd, "folder.json"));
      throw new SyncError("already_synced", o.stateDir ? `${sd} holds a synced folder's state already` : root);
    } catch (e) {
      if (e instanceof SyncError) throw e;
    }
    if (o.stateDir && resolve(sd) === resolve(root)) throw new SyncError("bad_state_dir", "stateDir is the synced folder itself");
    await fs.mkdir(sd, PRIVATE_DIR); // one that is there already keeps its permissions
    if (o.stateDir && (await fs.realpath(sd)) === (await fs.realpath(root))) throw new SyncError("bad_state_dir", "stateDir is the synced folder itself (by another name)");
    if (o.limits !== undefined && !verifyLimits(folderId, owner, o.limits)) throw new SyncError("bad_limits", "the folder's limits are not signed by its owner");
    const limits = o.limits ? { ...(o.limits.maxFileBytes !== undefined ? { maxFileBytes: o.limits.maxFileBytes } : {}), sig: o.limits.sig } : undefined;
    const marker: Marker = { v: 1, folderId: hex(folderId), meshId: hex(o.meshId), owner, root: { dev: st.dev, ino: st.ino }, ...(o.stateDir ? { rootPath: await fs.realpath(root) } : {}), ...(limits ? { limits } : {}) };
    await fs.writeDurable(STATE(sd, "key"), new TextEncoder().encode(hex(seed)), PRIVATE_FILE);
    await fs.writeDurable(STATE(sd, "folder.json"), new TextEncoder().encode(JSON.stringify(marker)));
    return SyncFolder.open(root, o);
  }

  /** Opens a synced folder. Without its marker it refuses to run: an unmounted disk must not look like a folder whose
   * every file was deleted. */
  static async open(root: string, o: FolderOptions): Promise<SyncFolder> {
    const fs = o.fs ?? nodeFs;
    const sd = stateOf(root, o);
    let marker: Marker;
    try {
      marker = JSON.parse(new TextDecoder().decode(await fs.readFile(STATE(sd, "folder.json"))));
    } catch {
      throw new SyncError("no_marker", `${o.stateDir ? sd : root} is not a synced folder's state, or its disk is not there`);
    }
    if (marker.meshId !== hex(o.meshId)) throw new SyncError("wrong_mesh", "the folder belongs to another mesh");
    const external = !!o.stateDir;
    // the state is not on the folder's disk: the folder is checked by its path and identity (an unmounted disk's empty
    // mount point is another folder at the same path - it must pause, not look like every file was deleted)
    const st = external ? await rootCheck(fs, root, marker, o.confirmRoot) : await fs.lstat(root);
    // a state folder inside the synced folder is sync's own path there: never scanned, never written from a record.
    // Compared by real paths (a link, /tmp and /private/tmp, a Windows 8.3 name, NFD on macOS all name one folder)
    let ownRel: string[] = [];
    if (external) {
      const rootReal = (await fs.realpath(root)).normalize("NFC");
      const sdReal = (await fs.realpath(sd)).normalize("NFC");
      if (sdReal === rootReal) throw new SyncError("bad_state_dir", "stateDir is the synced folder itself");
      const rel = relative(rootReal, sdReal);
      if (rel && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)) ownRel = [rel.split(sep).join("/").toLowerCase()];
    }
    await lock(fs, sd);
    // 0.7: a key written before with everyone's permissions. One of another user's, or a disk without permissions,
    // stays as it is
    await fs.chmod(STATE(sd, "key"), PRIVATE_FILE).catch(() => {});
    // copied elsewhere (another disk, a USB stick, a backup put back): a new replica identity, so the copy and the
    // original never run as one replica (PLAN.md 5)
    let seed = fromHex(new TextDecoder().decode(await fs.readFile(STATE(sd, "key"))).trim());
    let copied = false;
    if (marker.root.ino && st.ino && (marker.root.ino !== st.ino || marker.root.dev !== st.dev)) {
      seed = replicaKey().seed;
      copied = true;
      marker.root = { dev: st.dev, ino: st.ino };
      await fs.writeDurable(STATE(sd, "key"), new TextEncoder().encode(hex(seed)), PRIVATE_FILE);
      await fs.writeDurable(STATE(sd, "folder.json"), new TextEncoder().encode(JSON.stringify(marker)));
    }
    // confirmed at a new path (the folder was moved): the marker follows it
    if (external && o.confirmRoot && marker.rootPath !== (await fs.realpath(root))) {
      marker.rootPath = await fs.realpath(root);
      await fs.writeDurable(STATE(sd, "folder.json"), new TextEncoder().encode(JSON.stringify(marker)));
    }
    const replica = new Replica({ meshId: o.meshId, folderId: fromHex(marker.folderId), owner: marker.owner, key: replicaKey(seed), ...(o.random ? { random: o.random } : {}) });
    const f = new SyncFolder(root, { ...o }, fs, marker, replica, copied); // its own copy: a mode or a fetch set later is this folder's alone
    f.ownRel = ownRel;
    await f.load();
    return f;
  }

  private async load() {
    const { items, cut, damaged, missing } = await readLog(this.fs, STATE(this.stateDir, "records.log"));
    const recs = items.filter((x): x is Extract<LogItem, { kind: "record" }> => x.kind === "record");
    const stubs = items.filter((x): x is Extract<LogItem, { kind: "stub" }> => x.kind === "stub").map((x) => x.stub);
    this.replica.receiveRecords(recs);
    this.replica.receiveStubs(stubs);
    for (const r of recs) this.written.add(key32(sha(r.bytes)));
    for (const s of stubs) this.written.add("s" + key32(s.leaf));
    this.index = new DirtyMap(Object.entries(await this.readJson<Record<string, DiskEntry>>("index.json", {})));
    // JSON gives every occurrence its own string: share the repeated ones (the file's hash in its one chunk, the replica
    // ids and epochs of the vectors)
    for (const e of this.index.values()) {
      if (e.sha256) e.chunks = chunkList(e.chunks, e.sha256);
      for (const v of e.vector) {
        v[0] = internHex(v[0]);
        v[1] = internHex(v[1]);
      }
    }
    this.index.dirty = false;
    if (cut || damaged || missing) this.forgetLost(damaged || missing);
    for (const e of this.index.values()) if (e.real !== undefined) this.renamed = true;
    const listed: unknown = await this.readJson<unknown>("trash.json", []);
    this.trash = Array.isArray(listed) ? listed.filter((t): t is TrashItem => typeof t?.trash === "string" && typeof t.path === "string" && Array.isArray(t.chunks)) : [];
    this.trashWritten = JSON.stringify(this.trash);
    await this.recover();
    this.caseInsensitive = await this.probeCase();
  }

  /** 0.6.5: the record log lost records (a damaged disk, a deleted file). An index entry says "this file is in step with
   * the folder", and without its record the folder's state would look like someone deleted the file - it would go to the
   * trash. So an entry no held record accounts for is forgotten: the file is looked at as a new one, and recorded again. */
  private forgetLost(tell: boolean) {
    let n = 0;
    for (const [p, e] of [...this.index]) {
      const want = keyOf(e);
      if (this.replica.acceptedAt(p).some((h) => h.rec.kind !== "delete" && keyOf({ type: h.rec.type!, size: h.rec.size ?? 0, exec: !!h.rec.exec, ...(h.rec.sha256 ? { sha256: h.rec.sha256 } : {}) }) === want)) continue;
      this.index.delete(p);
      n++;
    }
    if (n || (tell && this.index.size)) this.notices.push({ path: "", reason: `the record log was damaged or missing: ${n} files and folders are recorded again as they are on this disk` });
  }
  /** Said once, in the next pass's report. */
  private notices: SyncReport["skipped"] = [];

  /** Whether any name on this disk differs from its path (only then the lookups below are needed). */
  private renamed = false;
  /** Where `p` is on this disk: under the name its folder really holds (`real`), which may be another Unicode form. */
  private at(p: string, e: DiskEntry | undefined = this.index.get(p)): string {
    if (!this.renamed) return join(this.root, p);
    if (e?.real !== undefined) return join(this.root, e.real);
    for (let k = p.lastIndexOf("/"); k > 0; k = p.lastIndexOf("/", k - 1)) {
      const real = this.index.get(p.slice(0, k))?.real;
      if (real !== undefined) return join(this.root, real + p.slice(k));
    }
    return join(this.root, p);
  }

  private async readJson<T>(name: string, fallback: T): Promise<T> {
    try {
      return JSON.parse(new TextDecoder().decode(await this.fs.readFile(STATE(this.stateDir, name))));
    } catch {
      return fallback;
    }
  }
  private writeJson(name: string, v: unknown) {
    return this.fs.writeDurable(STATE(this.stateDir, name), new TextEncoder().encode(JSON.stringify(v)));
  }

  private async probeCase(): Promise<boolean> {
    // on the folder's own disk (the state may live on another): a name sync keeps for itself, gone at once
    const at = (n: string) => (this.o.stateDir ? join(this.root, n + PART_SUFFIX) : STATE(this.stateDir, n));
    const probe = at("CaseProbe");
    await this.fs.writeDurable(probe, new Uint8Array());
    let insensitive = false;
    try {
      await this.fs.lstat(at("caseprobe"));
      insensitive = true;
    } catch {
      insensitive = false;
    }
    await this.fs.rm(probe);
    return insensitive;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const d of this.downloads.values()) d.stop(); // what has come stays in the part, for the next run
    await Promise.allSettled([...this.downloads.values()].map((d) => d.finished));
    await this.exclusive(async () => {
      this.watchClock();
      await this.writeTrash();
      await this.persistNow();
      await this.fs.rm(STATE(this.stateDir, "lock.boot"));
      await this.fs.rm(STATE(this.stateDir, "lock"));
    });
  }

  /** One at a time: a sync, a compaction, a receive and a persist never run into each other (a transport syncs in the
   * background while the program may call sync itself; two passes interleaved would scan, record and apply over each
   * other, and a persist during a compaction would append to a log being replaced). */
  private chain: Promise<unknown> = Promise.resolve();
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => {});
    return run;
  }

  // ---------- records on disk ----------

  /** For a watcher: whether `p` is one of sync's own paths here (the state, the trash, a file being received) - never a
   * change of the folder. */
  isOwnPath(p: string): boolean {
    return this.own(p);
  }
  /** What the index holds at `p` (as of the last pass). */
  indexed(p: string): "file" | "dir" | undefined {
    return this.index.get(p)?.type;
  }

  /** Owners: gives `principal` rights (bits of RIGHTS), optionally until a time, and writes the grant to the log - in
   * turn with the passes, like every other change of the records. */
  grant(principal: string, rights: number, until?: number): Promise<void> {
    return this.exclusive(async () => {
      this.replica.grant(principal, rights, until);
      await this.persistNow();
    });
  }

  /** Signs what was written and appends every record and stub not yet on disk to the log. */
  persist(): Promise<void> {
    return this.exclusive(() => this.persistNow());
  }

  private async persistNow(): Promise<void> {
    this.replica.flush();
    const items: LogItem[] = [];
    for (const r of this.replica.records()) {
      const k = key32(r.hash); // the replica keeps each record's hash: no hashing of every record on each persist
      if (!this.written.has(k)) {
        items.push({ kind: "record", ...r });
        this.written.add(k);
      }
    }
    for (const s of this.replica.stubs()) {
      const k = "s" + key32(s.leaf);
      if (!this.written.has(k)) {
        items.push({ kind: "stub", stub: s });
        this.written.add(k);
      }
    }
    await appendLog(this.fs, STATE(this.stateDir, "records.log"), items);
  }

  /** Rewrites the record log as a snapshot: the records that still count and stubs for the rest (PLAN.md 6). The new
   * log is written next to the old one and renamed over it, so a crash leaves one or the other. */
  compact(): Promise<{ before: number; after: number }> {
    return this.exclusive(() => this.compactNow());
  }

  private async compactNow(): Promise<{ before: number; after: number }> {
    await this.persistNow();
    const file = STATE(this.stateDir, "records.log");
    const before = (await this.fs.readFile(file).catch(() => new Uint8Array())).length;
    const snap = this.replica.snapshot();
    const items: LogItem[] = [...snap.records.map((r) => ({ kind: "record" as const, ...r })), ...snap.stubs.map((stub) => ({ kind: "stub" as const, stub }))];
    const bytes = Buffer.concat(items.map(encodeItem));
    await this.fs.writeDurable(file, bytes);
    // what the snapshot left out stays marked as written: the replica still holds it in memory, and the next persist
    // would append all of it again
    for (const s of snap.stubs) this.written.add("s" + key32(s.leaf));
    return { before, after: bytes.length };
  }

  // ---------- limits (0.6.4) ----------

  /** The limits in force here: the owner's, when their signature holds (a marker edited by hand counts for nothing). */
  get limits(): FolderLimits {
    return this.checkedLimits().limits;
  }
  /** The owner's signed limits, as an invitation carries them. */
  get signedLimits(): SignedLimits | undefined {
    return this.checkedLimits().signed;
  }
  /** The marker's limits, their signature checked once (not for every file of a pass). */
  private limitsSeen?: { limits: FolderLimits; signed?: SignedLimits };
  private checkedLimits(): { limits: FolderLimits; signed?: SignedLimits } {
    if (!this.limitsSeen) {
      const l = this.marker.limits;
      this.limitsSeen = l && verifyLimits(fromHex(this.marker.folderId), this.marker.owner, l) ? { limits: l.maxFileBytes !== undefined ? { maxFileBytes: l.maxFileBytes } : {}, signed: l } : { limits: {} };
    }
    return this.limitsSeen;
  }
  /** The genesis owner only: sets the folder's limits (signed, kept in the marker, passed on with each invitation).
   * Set them before inviting: a replica that joined earlier keeps what it was given. */
  async setLimits(l: FolderLimits): Promise<SignedLimits> {
    if (this.replica.principal !== this.marker.owner) throw new SyncError("not_owner", "only the folder's first owner sets its limits");
    const signed = signLimits(fromHex(this.marker.folderId), l, this.replica.identity.key.priv);
    const next: Marker = { ...this.marker, limits: signed };
    await this.fs.writeDurable(STATE(this.stateDir, "folder.json"), new TextEncoder().encode(JSON.stringify(next)));
    (this as { marker: Marker }).marker = next;
    this.limitsSeen = undefined;
    return signed;
  }
  private tooBig(e: { type?: string; size?: number } | undefined): boolean {
    const max = this.limits.maxFileBytes;
    return max !== undefined && e?.type === "file" && (e.size ?? 0) > max;
  }

  // ---------- modes (PLAN.md 4) ----------

  get mode(): FolderMode {
    return this.o.mode ?? "both";
  }

  /** Changes this replica's mode; the next sync works by it. */
  setMode(mode: FolderMode): void {
    if (mode !== "both" && mode !== "send" && mode !== "receive") throw new SyncError("bad_mode", String(mode));
    (this.o as { mode?: FolderMode }).mode = mode;
  }

  /** `send`: makes what this disk holds the newest version of every path where the folder's state says otherwise
   * (a write or a delete on top of every version known). Returns the paths. */
  override(): Promise<string[]> {
    return this.exclusive(async () => {
      if (!this.replica.canWrite()) throw new SyncError("not_allowed", "this replica may not write to the folder");
      await this.checkRoot();
      const report: SyncReport = { recorded: [], applied: [], trashed: [], skipped: [] };
      this.ignore = await this.loadIgnore();
      const disk = await this.scan(report, true);
      const view = this.replica.view();
      const out: string[] = [];
      const every = (p: string) => {
        this.replica.resolveConflicts(new Set([p]));
        return merge(...this.replica.acceptedAt(p).map((h) => h.rec.vector ?? []));
      };
      const paths = [...new Set([...disk.keys(), ...view.keys()])].filter((p) => !this.own(p) && !this.ignore.ignored(p, (disk.get(p) ?? view.get(p))?.type === "dir"));
      for (const p of paths.filter((x) => disk.has(x)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))) {
        const d = disk.get(p)!;
        if (keyOf(view.get(p)) === keyOf(d)) continue;
        if (this.tooBig(d)) continue; // 0.6.4: over the folder's limit, kept here only
        const rec = this.replica.write(p, contentOf(d), { basis: every(p) });
        this.index.set(p, { ...d, vector: toHexRefs(rec.vector!) });
        this.notePlaces(this.at(p, d), d.chunks);
        out.push(p);
      }
      for (const p of paths.filter((x) => !disk.has(x)).sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1))) {
        this.replica.remove(p, { basis: every(p), type: view.get(p)!.type });
        this.index.delete(p);
        out.push(p);
      }
      await this.persistNow();
      await this.syncDirs();
      await this.writeIndex();
      return out;
    });
  }

  /** `receive`: gives up every local change for the network's version - the local files go to the trash. Returns the
   * paths. */
  async revert(): Promise<string[]> {
    const { out, report } = await this.exclusive(async () => {
      await this.checkRoot();
      const report: SyncReport = { recorded: [], applied: [], trashed: [], skipped: [] };
      this.ignore = await this.loadIgnore();
      const disk = await this.scan(report, true);
      const paths = [...new Set([...disk.keys(), ...this.index.keys()])].filter((p) => keyOf(disk.get(p)) !== keyOf(this.index.get(p)));
      const out: string[] = [];
      for (const p of paths.sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1))) {
        const d = disk.get(p);
        if (d) {
          if (d.type === "file") await this.removeLocal(p, d, d, report);
          else await this.fs.rmdir(this.at(p, d)).catch(() => undefined); // a folder with nothing local left in it
        }
        this.index.delete(p); // the network's version is written by the pass below
        out.push(p);
      }
      return { out, report: await this.syncNow({}) };
    });
    await this.finish(report);
    return out;
  }

  /** A burst of replacements of one file (someone typing on another computer) keeps the version from before the burst:
   * the one just moved to the trash goes when the trash already holds a version of that path from less than
   * `trashBurstMs` ago. Runs after the replace's journal entry is closed, so a crash never leaves a replace half done. */
  private async coalesceTrash(p: string) {
    const burst = this.o.trashBurstMs ?? 0;
    if (burst <= 0) return;
    const last = this.trash[this.trash.length - 1];
    if (!last || last.path !== p) return;
    const earlier = this.trash.slice(0, -1).filter((t) => t.path === p).pop();
    if (!earlier || last.time - earlier.time >= burst) return;
    try {
      await this.fs.rm(join(this.root, last.trash));
      this.trash.pop();
    } catch {
      // still in the trash: kept, which is the safe side
    }
  }

  /** A local file that met a network change in `receive` mode moves aside: `name.local-<UTC time>.ext`. */
  private async localCopy(p: string, d: DiskEntry): Promise<string> {
    const slash = p.lastIndexOf("/");
    const dir = p.slice(0, slash + 1);
    const name = p.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    const t = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    const abs = this.at(p, d);
    for (let n = 1; ; n++) {
      const rel = `${dir}${stem}.local-${t}${n > 1 ? `-${n}` : ""}${ext}`;
      const to = join(dirname(abs), rel.slice(slash + 1));
      if (await this.fs.lstat(to).then(() => true, () => false)) continue;
      await this.inside(dirname(abs));
      const st = await this.fs.lstat(abs);
      if (!sameStat(st, d)) throw Object.assign(new Error("changed while syncing (left for the next scan)"), { code: "changed" });
      await this.fs.rename(abs, to);
      return rel;
    }
  }

  /** Where chunks this replica lacks come from (the transport sets it). */
  useFetch(fetch: FolderOptions["fetch"]): void {
    (this.o as { fetch?: FolderOptions["fetch"] }).fetch = fetch;
  }

  /** Takes records and stubs from a peer and keeps them. */
  receive(records: Parameters<Replica["receiveRecords"]>[0], stubs: Parameters<Replica["receiveStubs"]>[0] = []): Promise<number> {
    return this.exclusive(async () => {
      const n = this.replica.receiveRecords(records) + this.replica.receiveStubs(stubs);
      if (n) {
        this.unapplied = true;
        await this.persistNow();
      }
      return n;
    });
  }

  // ---------- one cycle ----------

  /** Scans, records local changes, applies the folder's state to disk. `full` hashes every file whatever its size and
   * times say (an integrity pass: run it now and then, PLAN.md 8). `paths` (0.6): look only at these paths (and, for a
   * folder, everything in it) - what a watcher or an editor says changed; the rest of the folder is taken as the index
   * has it. `paths: []` only applies what came from the network. A change of `.hromada-ignore` scans everything.
   * 0.7: it ends when the large files it asked for are in place too, but other passes run meanwhile; `wait: false` ends
   * with the pass itself (each large file is put in place by a pass of its own, and `finish` waits for them). */
  async sync(o: { full?: boolean; paths?: readonly string[]; confirmMass?: boolean; wait?: boolean } = {}): Promise<SyncReport> {
    const report = await this.exclusive(() => this.syncNow(o).finally(() => {
      this.unapplied = false; // brought, on its way, or not to be had now
    }));
    return o.wait === false ? report : this.finish(report);
  }

  /** Waits for the large files a pass left on their way, and gives the report of it all. */
  async finish(first: SyncReport): Promise<SyncReport> {
    let report = first;
    let coming = comingOf.get(first) ?? new Set<Download>();
    const seen = new Set<SyncReport>();
    while (coming.size) {
      const got = await Promise.all([...coming].map((d) => d.finished));
      coming = new Set();
      for (const g of got) {
        if (seen.has(g)) continue; // several files put in place by one pass
        seen.add(g);
        report = mergeReports(report, g);
        for (const d of comingOf.get(g) ?? []) coming.add(d);
      }
    }
    return report;
  }

  /** Before anything scans: the folder is still the one synced - its marker there (default), or its path and identity
   * (`stateDir`). A missing disk must pause, never look like every file was deleted. */
  private async checkRoot() {
    if (this.o.stateDir) await rootCheck(this.fs, this.root, this.marker, false);
    else
      try {
        await this.fs.lstat(STATE(this.stateDir, "folder.json"));
      } catch {
        throw new SyncError("no_marker", "the folder's marker is gone (disk not there?): paused");
      }
  }

  private async syncNow(o: { full?: boolean; paths?: readonly string[]; confirmMass?: boolean }): Promise<SyncReport> {
    const coming = new Set<Download>();
    const report: SyncReport = { recorded: [], applied: [], trashed: [], skipped: this.notices.splice(0) };
    this.placing = undefined; // what comes from here on needs a pass after this one
    // the paths of large files that have come are looked at too: what the person did there meanwhile is recorded, and the
    // two versions both stay
    const come = [...this.downloads.values()].filter((d) => d.done).map((d) => d.path);
    // SYNC_TIMING=1: how long each phase of a pass took (for measuring large folders)
    const t = process.env.SYNC_TIMING === "1" ? { at: performance.now(), out: [] as string[] } : undefined;
    const lap = (name: string) => {
      if (!t) return;
      const now = performance.now();
      t.out.push(`${name} ${(now - t.at).toFixed(0)}`);
      t.at = now;
    };
    await this.checkRoot();
    this.ignore = await this.loadIgnore();
    const disk = o.paths && !o.full ? await this.scanPaths(report, come.length ? [...o.paths, ...come] : o.paths) : await this.scan(report, o.full);
    lap("scan");
    // 0.6.5: an owner's pass ends the rights whose `until` has passed (SPEC 5.2) - reading stops by the clock at once,
    // writing only with a signed revocation
    const expired = this.replica.isOwner() ? this.replica.expireGrants() : [];
    if (expired.length) report.expired = expired;
    await this.record(disk, report, o.confirmMass);
    lap("record");
    // conflicts are recorded as soon as a writer sees them, so their copies become ordinary files everywhere (a
    // replica in `receive` mode announces nothing, a resolution neither)
    if (this.replica.canWrite() && this.mode !== "receive") this.replica.resolveConflicts();
    lap("resolve");
    await this.persistNow();
    lap("persist");
    if (this.mode !== "send") await this.apply(disk, report, coming); // `send`: nothing of the others is written here
    lap("apply");
    await this.syncDirs();
    await this.writeIndex();
    lap("index");
    this.watchClock();
    await this.cleanDue();
    await this.writeTrash();
    if (t) console.log(`pass ms: ${t.out.join(", ")}`);
    comingOf.set(report, coming);
    return report;
  }

  /** A state entry brought into the index, with the index entry it was brought into (apply skips the pair). */
  private readonly synced = new WeakMap<Entry, DiskEntry>();

  /** The index and the trash list are written only when they changed: an idle pass over 100 000 files writes nothing. */
  private async writeIndex() {
    if (!this.index.dirty) return;
    await this.writeJson("index.json", Object.fromEntries(this.index));
    this.index.dirty = false;
  }
  private trashWritten = "[]";
  private async writeTrash() {
    const text = JSON.stringify(this.trash);
    if (text === this.trashWritten) return;
    await this.writeJson("trash.json", this.trash);
    this.trashWritten = text;
  }

  /** Folders that received new files this pass: each made durable once, before the index names those files (a file
   * the index names but a power cut lost would otherwise look deleted here). */
  private readonly unsyncedDirs = new Set<string>();
  /** `dir` got a new entry - and so may every folder above it that `mkdir` just made: all of them up to the root. */
  private unsynced(dir: string) {
    const root = resolve(this.root);
    for (let d = resolve(dir); d.length >= root.length; d = dirname(d)) {
      this.unsyncedDirs.add(d);
      if (d === root || dirname(d) === d) break;
    }
  }
  private async syncDirs() {
    for (const d of this.unsyncedDirs) await this.fs.syncDir(d);
    this.unsyncedDirs.clear();
  }

  private text(rel: string): Promise<string> {
    return this.textAt(join(this.root, rel));
  }
  private async textAt(abs: string): Promise<string> {
    try {
      return new TextDecoder().decode(await this.fs.readFile(abs));
    } catch (e) {
      // no such file: no rules. One that is there but cannot be read now stops the pass: without its rules, what it
      // ignores (a .env, node_modules) would be recorded and sent to everyone
      if (gone(e) || (e as NodeJS.ErrnoException).code === "EISDIR") return "";
      throw e;
    }
  }

  // ---------- scan ----------

  private async scan(report: SyncReport, full = false): Promise<Map<string, DiskEntry>> {
    const disk = new Map<string, DiskEntry>();
    this.partsSeen.clear();
    await this.walk(disk, "", full, report);
    return disk;
  }

  /** Everything under the folder `rel` ("" = the root) into `disk`. */
  private async walk(disk: Map<string, DiskEntry>, rel: string, full: boolean, report: SyncReport): Promise<void> {
    let entries: Awaited<ReturnType<DiskFs["readdir"]>>;
    try {
      entries = await this.fs.readdir(rel ? join(this.root, rel) : this.root);
    } catch (e) {
      if (!rel || !(gone(e) || unreadable(e))) throw e;
      if (unreadable(e)) this.keep(disk, rel.normalize("NFC"), e, report);
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    const dirs: string[] = [];
    let next = 0;
    const one = async () => {
      while (next < entries.length) {
        const name = entries[next++]!.name;
        const at = rel ? `${rel}/${name}` : name;
        if (PART_NAME.test(name)) this.partsSeen.add(join(this.root, at));
        const p = at.normalize("NFC");
        if (name !== name.normalize("NFC") && names.has(name.normalize("NFC"))) {
          report.skipped.push({ path: p, reason: "two files here have this name, written in two Unicode forms: only one is synced" });
          continue;
        }
        let st: Stats;
        try {
          st = await this.fs.lstat(join(this.root, at));
        } catch (e) {
          if (gone(e)) continue;
          if (!unreadable(e)) throw e;
          this.keep(disk, p, e, report);
          continue;
        }
        if (await this.visit(disk, p, at, st, full, report)) dirs.push(at);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_READS, entries.length) }, one));
    for (const d of dirs) await this.walk(disk, d, full, report);
  }

  /** What cannot be read now is taken as the index has it, with everything in it: never a delete, and no reason to stop
   * the pass for the rest of the folder. */
  private keep(disk: Map<string, DiskEntry>, p: string, e: unknown, report: SyncReport) {
    if (this.ignore.ignored(p, false) || this.ignore.ignored(p, true)) return;
    report.skipped.push({ path: p, reason: `${(e as NodeJS.ErrnoException).code}: cannot be read now (left for the next scan)`, retry: true });
    const was = this.index.get(p);
    if (!was) return;
    disk.set(p, was);
    if (was.type === "dir") for (const [k, x] of this.index) if (k.startsWith(p + "/")) disk.set(k, x);
  }

  /** One file or folder seen on disk (as `rel`, its name there) into `disk`, as a scan takes it; true for a folder to go
   * into. */
  private async visit(disk: Map<string, DiskEntry>, p: string, rel: string, st: Stats, full: boolean, report: SyncReport): Promise<boolean> {
    if (this.ignore.ignored(p, st.isDirectory())) return false;
    if (rel !== p) this.renamed = true;
    const put = (e: DiskEntry) => void disk.set(p, named(e, p, rel));
    try {
      checkPath(p);
    } catch {
      report.skipped.push({ path: p, reason: "a path the format cannot carry" });
      return false;
    }
    if (st.isSymbolicLink()) {
      report.skipped.push({ path: p, reason: "a link (links are not synced)" });
      return false;
    }
    if (st.isDirectory()) {
      put({ type: "dir", size: 0, mtimeMs: st.mtimeMs, ino: st.ino, exec: false, chunks: [], vector: this.index.get(p)?.vector ?? [] });
      return true;
    }
    if (st.isFile()) {
      const prev = this.index.get(p);
      if (!full && prev && prev.type === "file" && prev.ctimeMs !== undefined && sameStat(st, prev)) {
        put(prev);
        return false;
      }
      // 0.6.4: over the folder's limit, never recorded: not read either (a light entry, so it is neither hashed on every
      // pass nor taken for a delete)
      const max = this.limits.maxFileBytes;
      if (max !== undefined && st.size > max) {
        put({ type: "file", size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, exec: this.isExec(st, prev), chunks: [], vector: prev?.vector ?? [] });
        return false;
      }
      let h: Awaited<ReturnType<SyncFolder["hash"]>>;
      try {
        h = await this.hash(join(this.root, rel));
      } catch (e) {
        if (gone(e)) return false;
        if (!unreadable(e)) throw e;
        this.keep(disk, p, e, report);
        return false;
      }
      if (!h) {
        report.skipped.push({ path: p, reason: "changing while read (left for the next scan)", retry: true });
        if (prev) disk.set(p, prev); // not a delete
        return false;
      }
      put({ type: "file", size: h.size, mtimeMs: h.st.mtimeMs, ctimeMs: h.st.ctimeMs, ino: h.st.ino, exec: this.isExec(h.st, prev), sha256: h.sha256, chunks: chunkList(h.chunks, h.sha256), vector: prev?.vector ?? [] });
      return false;
    }
    report.skipped.push({ path: p, reason: "not a file or a folder" });
    return false;
  }

  /** A scan of some paths only (0.6): the folder as the index has it, with these paths - and, for a folder, everything
   * in it - read again from disk. The result is what a full scan would give for those paths: a path that is gone takes
   * its subtree with it, a new path brings the folders above it that the index lacks, and on a disk that ignores case
   * a path is taken by the name its folder really holds (a rename that only changes case). */
  private async scanPaths(report: SyncReport, given: readonly string[]): Promise<Map<string, DiskEntry>> {
    const scopes = new Set<string>();
    for (const raw of given) {
      const p = normalizePath(raw);
      if (p === undefined) {
        report.skipped.push({ path: String(raw), reason: "not a path inside the folder" });
        continue;
      }
      if (p === "" || p.toLowerCase() === ".hromada-ignore") return this.scan(report); // the root, or the rules: all
      if (this.own(p)) continue;
      scopes.add(p);
    }
    const disk = new Map(this.index);
    const drop = (p: string) => {
      const was = disk.get(p);
      disk.delete(p);
      // only a folder has anything under it (the index holds a folder before what is in it)
      if (was?.type === "dir") for (const k of [...disk.keys()]) if (k.startsWith(p + "/")) disk.delete(k);
    };
    const queue = [...scopes];
    // what a folder really holds, its names as they are (one readdir per folder per pass)
    const listed = new Map<string, string[]>();
    const namesIn = async (rel: string) => {
      let names = listed.get(rel);
      if (!names) {
        names = await this.fs.readdir(rel ? join(this.root, rel) : this.root).then((es) => es.map((e) => e.name), (e) => {
          if (gone(e)) return [] as string[];
          throw e;
        });
        listed.set(rel, names);
      }
      return names;
    };
    // the name on disk of a path given in NFC: itself, or the same name in another Unicode form
    const onDisk = new Map<string, string>();
    const realOf = async (p: string): Promise<string> => {
      if (isAscii(p)) return p;
      const known = onDisk.get(p);
      if (known !== undefined) return known;
      const k = p.lastIndexOf("/");
      const parent = k < 0 ? "" : await realOf(p.slice(0, k));
      const name = p.slice(k + 1);
      let real = name;
      if (!isAscii(name)) {
        const names = await namesIn(parent);
        if (!names.includes(name)) real = names.find((n) => n.normalize("NFC") === name) ?? name;
      }
      const rel = parent ? `${parent}/${real}` : real;
      onDisk.set(p, rel);
      return rel;
    };
    const done = new Set<string>();
    const look = async (p: string) => {
      drop(p);
      // the folders on the way must be real folders (a full scan neither goes through a link nor into a file)
      const segs = p.split("/");
      let ok = true;
      for (let i = 1; i < segs.length && ok; i++) {
        const a = segs.slice(0, i).join("/");
        const st = await this.fs.lstat(join(this.root, await realOf(a))).catch(absent);
        if (!st?.isDirectory() || st.isSymbolicLink()) {
          // a folder on the way is gone, or is a file or a link now: that folder itself changed - look at it (it takes
          // its subtree, this path with it)
          ok = false;
          if (!this.ignore.ignored(a, true)) queue.push(a);
        } else if (this.ignore.ignored(a, true)) ok = false;
        else if (!disk.has(a)) await this.visit(disk, a, await realOf(a), st, false, report);
      }
      if (!ok) return;
      const name = segs[segs.length - 1]!;
      const parent = segs.slice(0, -1).join("/");
      // the name as its folder holds it: on a disk that ignores case, lstat("Foo.md") also finds "foo.md" (one readdir
      // per folder per pass; a case-sensitive disk needs none, lstat is exact there)
      if (this.caseInsensitive) {
        const names = (await namesIn(await realOf(parent))).map((n) => n.normalize("NFC"));
        if (!names.includes(name)) {
          for (const other of names) if (other.toLowerCase() === name.toLowerCase()) queue.push(parent ? `${parent}/${other}` : other);
          return; // gone (with its subtree), or only under another case
        }
      }
      const rel = await realOf(p);
      const st = await this.fs.lstat(join(this.root, rel)).catch(absent);
      if (!st) return;
      if (await this.visit(disk, p, rel, st, false, report)) await this.walk(disk, rel, false, report);
    };
    const absent = (e: unknown) => {
      if (gone(e)) return undefined;
      throw e; // there, but not to be read now: never taken for a delete
    };
    while (queue.length) {
      const p = queue.shift()!;
      if (done.has(p)) continue;
      done.add(p);
      try {
        await look(p);
      } catch (e) {
        if (!unreadable(e)) throw e;
        this.keep(disk, p, e, report);
      }
    }
    return disk;
  }

  /** Windows has no such bit: what the folder says of the file stands (an edit there must not take it from a script). */
  private isExec(st: Stats, prev?: DiskEntry): boolean {
    if ((this.o.platform ?? process.platform) === "win32") return prev?.exec ?? false;
    return (st.mode & 0o111) !== 0;
  }

  /** Content-defined chunks and the SHA-256 of a file; undefined when it changed while being read (three tries). */
  private async hash(abs: string): Promise<{ size: number; sha256: string; chunks: [number, string][]; st: Stats } | undefined> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const fh = await this.fs.openRead(abs);
      let st0: Stats;
      const whole = createHash("sha256");
      const chunks: [number, string][] = [];
      let size = 0;
      try {
        st0 = await fh.stat();
        let pending = Buffer.alloc(0);
        // sized to the file (64 KiB to 1 MiB) and not zeroed: a first scan of 100 000 small files used to zero 100 GB
        const block = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(64 * 1024, st0.size + 1)));
        for (;;) {
          const n = await fh.read(block, size);
          if (n <= 0) break;
          const got = block.subarray(0, n);
          whole.update(got);
          size += n;
          pending = Buffer.concat([pending, got]);
          while (pending.length >= CHUNKING.max) {
            const cut = cdcCut(pending, pending.length, CHUNKING);
            chunks.push([cut, hex(sha(pending.subarray(0, cut)))]);
            pending = pending.subarray(cut);
          }
        }
        while (pending.length) {
          const cut = cdcCut(pending, pending.length, CHUNKING);
          chunks.push([cut, hex(sha(pending.subarray(0, cut)))]);
          pending = pending.subarray(cut);
        }
      } finally {
        await fh.close();
      }
      const st1 = await this.fs.lstat(abs);
      if (size === st0.size && sameStat(st1, st0)) return { size, sha256: whole.digest("hex"), chunks, st: st1 };
    }
    return undefined;
  }

  // ---------- local changes into records ----------

  private async record(disk: Map<string, DiskEntry>, report: SyncReport, confirmMass = false) {
    const paths = [...new Set([...disk.keys(), ...this.index.keys()])];
    const differs = paths.filter((p) => keyOf(disk.get(p)) !== keyOf(this.index.get(p)));
    // 0.6.2: a held path's change waits, unrecorded, until it is released
    const changed = this.o.hold ? differs.filter((p) => !this.o.hold!(p)) : differs;
    if (changed.length < differs.length) for (const p of differs) if (!changed.includes(p)) report.skipped.push({ path: p, reason: "held (recorded when released)" });
    // 0.6.4: a file over the owner's limit stays on this disk only
    for (let k = changed.length - 1; k >= 0; k--) {
      const p = changed[k]!;
      if (this.tooBig(disk.get(p))) { changed.splice(k, 1); report.skipped.push({ path: p, reason: `larger than this folder allows (${this.limits.maxFileBytes} bytes): kept here only` }); }
    }
    // stat-only changes (a touch, a move of the same bytes in place): keep the fresh stat
    for (const p of paths) {
      const d = disk.get(p);
      const i = this.index.get(p);
      if (d && i && d !== i && keyOf(d) === keyOf(i) && !sameEntryStat(d, i)) this.index.set(p, { ...d, vector: i.vector });
    }
    if (!changed.length) return;
    if (this.mode === "receive") {
      for (const p of changed) report.skipped.push({ path: p, reason: "a local change, kept here only (receive mode)" });
      return;
    }
    // a mass change pauses before it spreads (a disk not mounted right, ransomware)
    const synced = [...this.index.values()].filter((e) => e.type === "file").length;
    const deleted = changed.filter((p) => this.index.get(p)?.type === "file" && !disk.has(p)).length;
    const modified = changed.filter((p) => this.index.get(p)?.type === "file" && disk.get(p)?.type === "file").length;
    const { ratio, min } = this.o.mass ?? { ratio: 0.5, min: 100 };
    if (!this.o.confirmMass && !confirmMass && ((deleted > min && deleted > ratio * synced) || (modified > min && modified > ratio * synced))) {
      throw new SyncError("mass_change", `${deleted} files deleted and ${modified} changed of ${synced}: paused until confirmed`);
    }
    if (!this.replica.canWrite()) {
      for (const p of changed) report.skipped.push({ path: p, reason: "a local change this replica may not write (kept here only)" });
      return;
    }
    // a conflict on a changed path is recorded first, all at once (write and remove would each do it, one state
    // computation per path); then the changes are recorded in one batch over that state (0.6: a first scan of N files
    // computed the whole state N times)
    this.replica.resolveConflicts(new Set(changed));
    const view = this.replica.view();
    const writes = changed.filter((p) => disk.has(p)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
    const deletes = changed.filter((p) => !disk.has(p)).sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1));
    this.replica.batch(() => this.recordAll(writes, deletes, disk, view, report));
  }

  private recordAll(writes: string[], deletes: string[], disk: Map<string, DiskEntry>, view: Map<string, Entry>, report: SyncReport) {
    for (const p of writes) {
      const d = disk.get(p)!;
      const i = this.index.get(p);
      const v = view.get(p);
      if (!i && v && keyOf(v) === keyOf(d)) {
        // the same content already arrived from elsewhere: nothing to record
        this.index.set(p, { ...d, vector: toHexRefs(v.vector) });
        continue;
      }
      const rec = this.replica.write(p, contentOf(d), { basis: this.basisFor(p, i) });
      this.index.set(p, { ...d, vector: toHexRefs(rec.vector!) });
      this.notePlaces(this.at(p, d), d.chunks);
      report.recorded.push(p);
    }
    for (const p of deletes) {
      const i = this.index.get(p)!;
      if (this.ignore.ignored(p, i.type === "dir")) {
        this.index.delete(p); // now ignored here: unmanaged, never a delete for the others (PLAN.md 8.5)
        continue;
      }
      if (view.has(p)) {
        this.replica.remove(p, { basis: this.basisFor(p, i), type: i.type });
        report.recorded.push(p);
      }
      this.index.delete(p);
    }
  }

  /** What a local change builds on: every version of the path whose content is what the disk held. The person saw that
   * content, so they saw each of those versions, whichever way it reached the disk. (Only the vector stored when the
   * file was written once left a resolve of the same content concurrent with a delete: the file came back without bytes.) */
  private basisFor(p: string, i: DiskEntry | undefined): Ref[] {
    if (!i) return [];
    // a conflict on the path is recorded first (write and remove would do it anyway, after the basis was taken)
    this.replica.resolveConflicts(new Set([p]));
    const want = keyOf(i);
    const same = this.replica.acceptedAt(p).filter((h) => h.rec.kind !== "delete" && keyOf({ type: h.rec.type!, size: h.rec.size ?? 0, exec: !!h.rec.exec, ...(h.rec.sha256 ? { sha256: h.rec.sha256 } : {}) }) === want);
    return merge(fromHexRefs(i.vector), ...same.map((h) => h.rec.vector ?? []));
  }

  // ---------- the folder's state onto disk ----------

  private async apply(disk: Map<string, DiskEntry>, report: SyncReport, coming: Set<Download>) {
    const view = this.replica.view();
    this.lacking.clear();
    const platform = this.o.platform ?? process.platform;
    // 0.6: only the paths where something differs go on - the state, the index and the disk agree on almost every path
    // of a large folder, and a pass that applies one record must not walk 100 000 of them. A state entry already
    // brought into the index (its vector written there) is remembered with that index entry and skipped at once.
    const paths: string[] = [];
    const look = (p: string) => {
      const v = view.get(p);
      const i = this.index.get(p);
      const d = disk.get(p);
      if (v && i && this.synced.get(v) === i && (d === i || keyOf(d) === keyOf(i))) return;
      if (!v && !i) return;
      paths.push(p);
    };
    for (const p of view.keys()) look(p);
    for (const p of this.index.keys()) if (!view.has(p)) look(p);
    // on a case-insensitive disk, the name already on the disk keeps it; among new ones, the first in sorted order -
    // decided among the names that differ only in case, for the paths going on
    const taken = new Map<string, string>();
    if (this.caseInsensitive && paths.length) {
      const wanted = new Set(paths.flatMap((p) => [p, ...parents(p)]).map(caseKey));
      const groups = new Map<string, string[]>();
      for (const p of view.keys()) {
        const k = caseKey(p);
        if (!wanted.has(k)) continue;
        const g = groups.get(k);
        if (g) g.push(p);
        else groups.set(k, [p]);
      }
      for (const [k, g] of groups) taken.set(k, g.sort((x, y) => Number(disk.has(y)) - Number(disk.has(x)) || (x < y ? -1 : x > y ? 1 : 0))[0]!);
    }
    const ups = paths.filter((p) => view.has(p)).sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1));
    const downs = paths.filter((p) => !view.has(p)).sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1));
    // 0.6: new files (nothing at their path) are written up to 8 at a time - each has its own .part, none touches the
    // journal or the trash, so their fsyncs overlap; replaces and deletes stay one by one
    // 0.6.4: the app may pause the whole pass (its own guard against a mass deletion, its quota)
    if (this.o.beforeApply && paths.length) {
      const plan: ApplyPlan = { deletes: 0, deleted: [], writes: 0, bytes: 0 };
      for (const p of paths) {
        const v = view.get(p), i = this.index.get(p);
        if (this.own(p) || this.o.hold?.(p) || this.tooBig(v) || this.ignore.ignored(p, (v ?? i)?.type === "dir")) continue;
        if (i?.type === "file" && v?.type !== "file") { plan.deletes++; plan.deleted.push(p); }
        if (v?.type === "file" && keyOf(v) !== keyOf(i)) { plan.writes++; plan.bytes += v.size; }
      }
      let go = true;
      if (plan.deletes > 0 || plan.writes > 0) try { go = (await this.o.beforeApply(plan)) !== false; } catch { go = false; }
      if (!go) {
        report.skipped.push({ path: "", reason: `paused: ${plan.deletes} deletions and ${plan.writes} files (${plan.bytes} bytes) from the network wait` });
        return;
      }
    }
    const writing = new Set<Promise<void>>();
    const fail = (p: string) => (e: unknown) => {
      if ((e as NodeJS.ErrnoException).code === "missing_chunk") this.lacking.add(p);
      report.skipped.push({ path: p, reason: `${(e as NodeJS.ErrnoException).code ?? "error"}: ${(e as Error).message}` });
    };
    for (const p of [...downs, ...ups]) {
      const v = view.get(p);
      const i = this.index.get(p);
      const d = disk.get(p);
      // 1: sync's own paths are never written from a record, and what is ignored here is left alone
      if (this.own(p)) {
        if (v) report.skipped.push({ path: p, reason: "a name sync keeps for itself (refused)" });
        continue;
      }
      if (this.ignore.ignored(p, (v ?? i)?.type === "dir")) continue;
      // 0.6.2: nothing is written to a held path; the network's version waits for its release
      if (this.o.hold?.(p)) {
        if (v && keyOf(v) !== keyOf(i)) report.skipped.push({ path: p, reason: "held (applied when released)" });
        continue;
      }
      // 0.6.4: a file over the owner's limit is not fetched nor written here (what this disk holds stays)
      if (this.tooBig(v)) {
        if (keyOf(v) !== keyOf(i)) report.skipped.push({ path: p, reason: `larger than this folder allows (${this.limits.maxFileBytes} bytes)` });
        continue;
      }
      if (keyOf(d) !== keyOf(i)) {
        // a local change not recorded (no right to write, receive mode, or unstable): untouched - unless, in receive
        // mode, the network changed the path too: then the local file steps aside as a local-only copy (PLAN.md 7.6)
        if (this.mode !== "receive" || !v || keyOf(v) === keyOf(i) || d?.type !== "file") continue;
        try {
          if (!(await this.ready(p, v, d, coming))) continue; // the local file stays at its place until the new one is here
          const copy = await this.localCopy(p, d);
          report.skipped.push({ path: p, reason: `a local change met the network's: kept here as ${copy}` });
          this.index.delete(p); // nothing is there now: should the next step fail, a later pass writes the file
          await this.materialize(p, v, undefined, report);
        } catch (e) {
          fail(p)(e);
        }
        continue;
      }
      if (keyOf(v) === keyOf(i)) {
        if (v && i) {
          // the same content, perhaps a newer vector (a resolve, the same bytes written elsewhere): into the index
          const vector = toHexRefs(v.vector);
          const e = sameRefs(vector, i.vector) ? i : { ...i, vector };
          if (e !== i) this.index.set(p, e);
          this.synced.set(v, e);
        }
        continue;
      }
      const why = v ? cannotCreate(p, platform) : undefined;
      if (why) {
        report.skipped.push({ path: p, reason: `cannot be created here: ${why}` });
        continue;
      }
      if (v && this.caseInsensitive && taken.get(caseKey(p)) !== p) {
        report.skipped.push({ path: p, reason: `another name differs only in case (${taken.get(caseKey(p))}) on this case-insensitive disk` });
        continue;
      }
      // 0.6.5: nor what is in such a folder: written into the other one, it would come back as that folder's own file
      const twin = v && this.caseInsensitive ? parents(p).find((q) => (taken.get(caseKey(q)) ?? q) !== q) : undefined;
      if (twin !== undefined) {
        report.skipped.push({ path: p, reason: `its folder ${twin} differs only in case from ${taken.get(caseKey(twin))} on this case-insensitive disk` });
        continue;
      }
      if (v && parents(p).some((q) => view.get(q)?.type === "file" || disk.get(q)?.type === "file")) {
        report.skipped.push({ path: p, reason: "a file stands where its folder should be" });
        continue;
      }
      try {
        if (!v) await this.removeLocal(p, i!, d, report);
        else if (v.type === "dir") {
          if (d?.type === "file") {
            // a folder won over a file of that name: the file goes to the trash first
            await this.removeLocal(p, i!, d, report);
            if (this.index.has(p)) continue;
          }
          const abs = this.at(p, d);
          await this.inside(dirname(abs));
          await this.fs.mkdir(abs);
          this.unsynced(abs);
          const st = await this.fs.lstat(abs);
          const entry = named({ type: "dir", size: 0, mtimeMs: st.mtimeMs, ino: st.ino, exec: false, chunks: [], vector: toHexRefs(v.vector) }, p, relOf(this.root, abs));
          this.index.set(p, entry);
          this.synced.set(v, entry);
          report.applied.push(p);
        } else if (!d) {
          const t: Promise<void> = this.ready(p, v, undefined, coming).then((ok) => (ok ? this.materialize(p, v, undefined, report) : undefined)).catch(fail(p)).finally(() => writing.delete(t));
          writing.add(t);
          if (writing.size >= PARALLEL_WRITES) await Promise.race(writing);
        } else if (await this.ready(p, v, d, coming)) await this.materialize(p, v, d, report);
      } catch (e) {
        fail(p)(e);
      }
    }
    await Promise.all(writing);
    // a large file on its way that no state asks for any more (deleted, now ignored here, or in place some other way)
    for (const [p, dl] of [...this.downloads]) {
      const v = view.get(p);
      if (v?.type === "file" && keyOf(v) !== keyOf(this.index.get(p)) && !this.ignore.ignored(p, false)) continue;
      dl.stop();
      this.downloads.delete(p);
      await dl.gathered;
      await this.clearParts(p);
    }
    await this.clearStaleParts(view);
  }

  // ---------- large files (0.7) ----------

  private readonly downloads = new Map<string, Download>();
  private readonly window = new Window();
  private closing = false;
  private slots = PARALLEL_LARGE;
  private readonly queued: (() => void)[] = [];
  /** What the parts hold, chunk by chunk: a source like any other file (checked when read). */
  private readonly parts = new Map<string, { path: string; chunks: [number, string][] }>();
  /** Parts seen by the last whole scan. */
  private readonly partsSeen = new Set<string>();
  /** Files the last passes could not write because no peer had a chunk. */
  private readonly lacking = new Set<string>();
  /** Whether a file waits for bytes no peer gave: worth another pass when there is a peer. */
  get incomplete(): boolean {
    return this.lacking.size > 0;
  }

  /** Whether `p` can be written by this pass. A file with much to be fetched is not: its bytes are asked for beside
   * the passes (`coming`), so a small edit does not wait for it, and when they are here a pass puts it in place. */
  private async ready(p: string, v: Entry, d: DiskEntry | undefined, coming: Set<Download>): Promise<boolean> {
    if (v.type !== "file" || !this.o.fetch) return true;
    const want = hex(v.sha256!);
    const was = this.downloads.get(p);
    if (was?.want === want) {
      if (!was.done) coming.add(was);
      return !!was.done;
    }
    const abs = this.at(p, d);
    const part = join(dirname(abs), `${partStem(p)}-${want.slice(0, 16)}${PART_SUFFIX}`);
    // what came of it before, of this version or another, is gone on with
    let large = this.partsOf(p).length > 0;
    if (!large && v.size >= LARGE) {
      let missing = 0;
      const counted = new Set<string>();
      for (const c of v.chunks) {
        const s = hex(c.sha);
        if (counted.has(s) || this.placesOf(s).length) continue;
        counted.add(s);
        missing += c.len;
        if (missing >= LARGE) break;
      }
      large = missing >= LARGE;
    }
    if (large && !d && (await this.fs.lstat(abs).then(() => true, (e) => !gone(e)))) large = false; // something unseen stands there: said below
    if (large) await this.makeDir(dirname(abs));
    if (this.closing) throw Object.assign(new Error("the folder closes"), { code: "closed" });
    if (was) {
      was.stop(); // another version is wanted now; what came of the old one is still a source for this one
      this.downloads.delete(p);
      if (!large) await was.gathered;
    }
    if (!large) return true;
    coming.add(this.download(p, v, want, part, was?.gathered));
    return false;
  }

  private download(p: string, v: Entry, want: string, part: string, after?: Promise<unknown>): Download {
    let end!: (e: Error) => void;
    const ended = new Promise<never>((_, no) => {
      end = no;
    });
    ended.catch(() => {});
    const dl: Download = {
      path: p,
      want,
      v,
      part,
      stopped: false,
      gathered: Promise.resolve(),
      stop() {
        dl.stopped = true;
        end(Object.assign(new Error("stopped"), { code: "stopped" }));
      },
      finished: Promise.resolve(emptyReport()),
    };
    this.downloads.set(p, dl);
    const all = (async () => {
      await after;
      await this.slot(ended);
      try {
        await this.gather(dl, ended);
      } finally {
        this.freeSlot();
      }
    })();
    dl.gathered = all.catch(() => {});
    const go = async (): Promise<SyncReport> => {
      try {
        await all;
      } catch (e) {
        const mine = this.downloads.get(p);
        if (mine === dl) this.downloads.delete(p); // a later pass goes on from what the part holds
        const code = (e as NodeJS.ErrnoException).code;
        const report = emptyReport();
        if (dl.stopped) {
          if (mine && mine !== dl) comingOf.set(report, new Set([mine])); // the newer version is on its way
          return report;
        }
        if (code === "missing_chunk") this.lacking.add(p);
        report.skipped.push({ path: p, reason: `${code ?? "error"}: ${(e as Error).message}` });
        return report;
      }
      return this.place();
    };
    dl.finished = go();
    dl.finished.catch(() => {}); // told to whoever waits; the next pass meets the same trouble and says so
    return dl;
  }

  private freeSlot() {
    const next = this.queued.shift();
    if (next) next();
    else this.slots++;
  }
  /** A few large files at once: the others wait their turn (or for their end). */
  private async slot(ended: Promise<never>) {
    if (this.slots > 0) {
      this.slots--;
      return;
    }
    let turn!: () => void;
    const mine = new Promise<void>((ok) => {
      turn = ok;
      this.queued.push(ok);
    });
    try {
      await Promise.race([mine, ended]);
    } catch (e) {
      const i = this.queued.indexOf(turn);
      if (i >= 0) this.queued.splice(i, 1);
      else this.freeSlot(); // its turn came at the same moment
      throw e;
    }
  }

  /** The pass that puts in place what has come: one for all that came while another pass ran. */
  private placing?: Promise<SyncReport>;
  private place(): Promise<SyncReport> {
    if (this.closing) return Promise.resolve(emptyReport());
    this.placing ??= this.sync({ paths: [], wait: false });
    return this.placing;
  }

  /** Brings a part to the whole file: what it holds already is read and checked chunk by chunk (a crash or a power cut
   * may have left anything there), the rest is fetched, and the SHA-256 of it all decides. */
  private async gather(dl: Download, ended: Promise<never>) {
    const { v, part } = dl;
    const stopNow = () => {
      if (dl.stopped) throw Object.assign(new Error("stopped"), { code: "stopped" });
    };
    stopNow();
    const dir = dirname(part);
    await this.inside(dir);
    // what an earlier run got of another version of this file: a source for the chunks the two share
    for (const e of await this.fs.readdir(dir)) {
      const other = join(dir, e.name);
      if (other === part || !e.isFile() || !e.name.startsWith(`${partStem(dl.path)}-`) || !e.name.endsWith(PART_SUFFIX) || this.parts.has(other)) continue;
      const h = await this.hash(other).catch(() => undefined);
      if (h) this.notePart(dl.path, other, h.chunks);
      stopNow();
    }
    // broken off before in this run: is the next chunk to be had at all? Else the part is not read again for nothing
    const had = this.parts.get(part)?.chunks.length;
    const next = had === undefined ? undefined : v.chunks[had];
    if (next && !(await Promise.race([this.chunk(next.sha, next.len, { later: true }), ended]))) throw missing(next.sha);
    const whole = createHash("sha256");
    let keep = 0;
    let k = 0;
    let goOn: DiskFs["writeOn"];
    const st = await this.fs.lstat(part).catch(() => undefined);
    if (st && (!st.isFile() || st.nlink > 1 || !this.fs.writeOn)) await this.fs.rm(part); // two names: one may be a file in place
    else if (st) {
      goOn = this.fs.writeOn;
      const fh = await this.fs.openRead(part);
      try {
        for (; k < v.chunks.length; k++) {
          const c = v.chunks[k]!;
          const buf = Buffer.alloc(c.len);
          if ((await fh.read(buf, keep)) !== c.len || !sha(buf).equals(c.sha)) break;
          whole.update(buf);
          keep += c.len;
          stopNow();
        }
      } finally {
        await fh.close();
      }
    }
    const held: [number, string][] = v.chunks.slice(0, k).map((c) => [c.len, hex(c.sha)]);
    this.parts.delete(part);
    this.notePart(dl.path, part, held);
    const self = this;
    let at = keep;
    async function* rest() {
      for await (const { b, c } of self.arrive(v.chunks, k, ended)) {
        whole.update(b);
        yield b;
        // written: a peer may have it from here
        const one: [number, string] = [c.len, hex(c.sha)];
        held.push(one);
        self.notePlaces(part, [one], at);
        at += c.len;
      }
    }
    try {
      if (goOn) await goOn(part, keep, rest());
      else await this.fs.writeNew(part, rest());
      if (whole.digest("hex") !== dl.want) throw Object.assign(new Error("the assembled file does not match its SHA-256"), { code: "checksum" });
      dl.done = await this.fs.lstat(part);
    } catch (e) {
      // kept to go on from: what came before a peer left. Nothing else is worth keeping (a full disk needs the room)
      if (!["missing_chunk", "stopped"].includes((e as NodeJS.ErrnoException).code ?? "") || !held.length) await this.dropPart(part);
      throw e;
    }
  }

  /** The chunks from number `from` on, in order, several asked for ahead. `ended`: a large file's (it may be stopped,
   * and what small files need goes before it). */
  private async *arrive(chunks: Entry["chunks"], from: number, ended?: Promise<never>) {
    const ahead: Promise<Uint8Array | undefined>[] = [];
    let next = from;
    for (let k = from; k < chunks.length; k++) {
      const most = ended ? this.window.limit + 2 : Math.min(8, this.window.limit);
      while (next < chunks.length && ahead.length < most) {
        const q = this.chunk(chunks[next]!.sha, chunks[next]!.len, { later: !!ended });
        q.catch(() => {}); // met when its turn comes, or never
        ahead.push(q);
        next++;
      }
      const c = chunks[k]!;
      const b = await (ended ? Promise.race([ahead.shift()!, ended]) : ahead.shift()!);
      if (!b) throw missing(c.sha);
      yield { b, c };
    }
  }

  private notePart(path: string, part: string, chunks: [number, string][]) {
    this.parts.set(part, { path, chunks });
    this.notePlaces(part, chunks);
  }
  private async dropPart(part: string) {
    this.parts.delete(part);
    await this.fs.rm(part).catch(() => {});
  }
  private partsOf(p: string): string[] {
    return [...this.parts].filter(([, x]) => x.path === p).map(([part]) => part);
  }
  /** Every part of `p`, whichever version. */
  private async clearParts(p: string) {
    for (const part of this.partsOf(p)) await this.dropPart(part);
  }
  /** Parts a crash or an older version left, for files nothing waits for any more. */
  private async clearStaleParts(view: Map<string, Entry>) {
    // this run's own, broken off, for a file no longer wanted
    for (const [part, { path }] of [...this.parts]) {
      const v = view.get(path);
      if (!this.downloads.has(path) && (v?.type !== "file" || keyOf(v) === keyOf(this.index.get(path)))) await this.dropPart(part);
    }
    const left = [...this.partsSeen].filter((x) => !this.parts.has(x));
    this.partsSeen.clear();
    if (!left.length) return;
    const waits = new Map<string, boolean>(); // by the beginning of the part's name: whether its file is still to come
    for (const [p, v] of view) if (v.type === "file") waits.set(partStem(p), keyOf(v) !== keyOf(this.index.get(p)));
    for (const part of left) {
      const w = waits.get(`.${PART_NAME.exec(basename(part))![1]}`);
      if (w) continue;
      const st = await this.fs.lstat(part).catch(() => undefined);
      // of a file in place here: at once. Of one this folder does not know (deleted since; or another program's): when old
      if (st?.isFile() && (w === false || Date.now() - st.mtimeMs > PART_STALE_MS)) await this.fs.rm(part).catch(() => {});
    }
  }

  /** Files (their SHA-256, hex) this replica knows of and is bringing now: large ones on their way, and after records
   * came in, whatever the pass that follows has to write. */
  coming(): Set<string> {
    const out = new Set<string>();
    for (const d of this.downloads.values()) if (!d.done && !d.stopped) out.add(d.want);
    if (this.unapplied) for (const [p, v] of this.replica.view()) if (v.type === "file" && v.sha256 && !this.downloads.has(p) && keyOf(v) !== keyOf(this.index.get(p))) out.add(hex(v.sha256));
    return out;
  }
  /** Records came in and no pass has seen them yet. */
  private unapplied = false;

  /** Whether a chunk not found here is about to be: part of a large file on its way, or just being put in place. */
  expects(want: Uint8Array): boolean {
    const w = Buffer.from(want);
    for (const d of this.downloads.values()) if (!d.stopped && d.v.chunks.some((c) => w.equals(c.sha))) return true;
    return false;
  }

  private rootReal?: string;
  /** Throws unless `dir` really is inside the folder (no junction or link in its parents leads out). */
  private async inside(dir: string) {
    this.rootReal ??= await this.fs.realpath(this.root);
    const real = await this.fs.realpath(dir);
    if (real !== this.rootReal && !real.startsWith(this.rootReal + sep)) throw Object.assign(new Error(`${dir} leads outside the folder`), { code: "escapes_folder" });
    // nor into sync's own folders by another name: realpath gives the long name of a Windows 8.3 alias (HROMAD~1)
    if (real !== this.rootReal && this.own(relative(this.rootReal, real).split(sep).join("/").normalize("NFC"))) throw Object.assign(new Error(`${dir} is one of sync's own folders`), { code: "reserved" });
  }

  private async removeLocal(p: string, i: DiskEntry, d: DiskEntry | undefined, report: SyncReport) {
    const abs = this.at(p, d);
    if (!d) {
      this.index.delete(p);
      return;
    }
    await this.inside(dirname(abs));
    if (i.type === "dir") {
      try {
        await this.fs.rmdir(abs);
        this.index.delete(p);
        report.applied.push(p);
      } catch {
        report.skipped.push({ path: p, reason: "a folder with files this replica keeps (ignored or local): left" });
      }
      return;
    }
    const st = await this.fs.lstat(abs);
    if (!sameStat(st, d)) {
      report.skipped.push({ path: p, reason: "changed while syncing (left for the next scan)", retry: true });
      return;
    }
    const trash = await this.trashPath(p);
    const id = hex(sha(new TextEncoder().encode(`${p}:${Date.now()}:${Math.random()}`))).slice(0, 16);
    await this.journal({ id, op: "trash", target: relOf(this.root, abs), trash, item: { path: p, ...(i.sha256 ? { sha256: i.sha256 } : {}), time: Date.now() } });
    await this.fs.rename(abs, join(this.root, trash));
    this.bin({ trash, path: p, ...(i.sha256 ? { sha256: i.sha256 } : {}), chunks: i.chunks, time: Date.now() });
    this.notePlaces(join(this.root, trash), i.chunks);
    await this.journalDone(id);
    this.index.delete(p);
    report.trashed.push(p);
  }

  private async trashPath(p: string): Promise<string> {
    const d = new Date();
    const day = d.toISOString().slice(0, 10);
    let rel = `${TRASH_DIR}/${day}/${p}`;
    for (let n = 1; ; n++) {
      try {
        await this.fs.lstat(join(this.root, rel));
        rel = `${TRASH_DIR}/${day}/${p}~${d.toISOString().slice(11, 19).replace(/:/g, "")}${n > 1 ? `-${n}` : ""}`;
      } catch {
        break;
      }
    }
    try {
      await this.fs.mkdir(dirname(join(this.root, rel)));
    } catch {
      // a file of an earlier trash item stands where a folder is needed (a file that became a folder): a flat name
      const flat = `${TRASH_DIR}/${day}/${p.split("/").join("__")}~${d.toISOString().slice(11, 23).replace(/[:.]/g, "")}`;
      await this.fs.mkdir(join(this.root, TRASH_DIR, day));
      return flat;
    }
    return rel;
  }

  /** Makes a file's folder, if it is not there. */
  private async makeDir(dir: string) {
    // the nearest folder that is there must be inside, before anything is made in it (a junction leads out)
    for (let at = dir; ; at = dirname(at)) {
      try {
        await this.inside(at);
        if (at !== dir) {
          await this.fs.mkdir(dir);
          await this.inside(dir);
        }
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT" || at === resolve(this.root) || at === dirname(at)) throw e;
      }
    }
  }

  /** Writes a file of the folder's state: built from chunks next to the target, checked, then put in place by rename,
   * the old file going to the trash first (PLAN.md 8.3). */
  private async materialize(p: string, v: Entry, d: DiskEntry | undefined, report: SyncReport) {
    const abs = this.at(p, d);
    const dir = dirname(abs);
    await this.makeDir(dir);
    if (d?.type === "dir") {
      // a file won over a folder of that name: the folder must be empty by now (its files were removed first)
      try {
        await this.fs.rmdir(abs);
      } catch {
        report.skipped.push({ path: p, reason: "a folder with files stands where the file goes: left" });
        return;
      }
      this.index.delete(p);
      d = undefined;
    }
    const stands = () => this.fs.lstat(abs).then(() => true, (e) => !gone(e));
    const unseen = () => void report.skipped.push({ path: p, reason: "something not scanned yet stands here (left for the next scan)", retry: true });
    if (!d && (await stands())) return unseen(); // before its bytes are asked for
    const want = hex(v.sha256!);
    const dl = this.downloads.get(p);
    const come = dl?.done && dl.want === want ? dl : undefined;
    const part = come ? come.part : join(dir, `${partStem(p)}${PART_SUFFIX}`);
    // a large file that has come stays for the next pass when this one cannot place it; anything else is made again
    const discard = async () => {
      if (!come) await this.fs.rm(part);
    };
    if (come) {
      const st = await this.fs.lstat(part).catch(() => undefined);
      if (!st || !sameStat(st, come.done!)) {
        // not the bytes that were checked
        this.downloads.delete(p);
        this.lacking.add(p);
        report.skipped.push({ path: p, reason: "its received bytes changed before they were put in place (left for the next pass)", retry: true });
        return;
      }
    } else {
      await this.fs.rm(part);
      const whole = createHash("sha256");
      const self = this;
      async function* pieces() {
        for await (const { b } of self.arrive(v.chunks, 0)) {
          whole.update(b);
          yield b;
        }
      }
      try {
        await this.fs.writeNew(part, pieces());
      } catch (e) {
        await this.fs.rm(part);
        throw e;
      }
      if (whole.digest("hex") !== want) {
        await this.fs.rm(part);
        throw Object.assign(new Error("the assembled file does not match its SHA-256"), { code: "checksum" });
      }
    }
    const id = hex(sha(new TextEncoder().encode(`${p}:${Date.now()}:${Math.random()}`))).slice(0, 16);
    let trash: string | undefined;
    if (d) {
      const st = await this.fs.lstat(abs);
      if (!sameStat(st, d)) {
        await discard();
        report.skipped.push({ path: p, reason: "changed while syncing (left for the next scan)", retry: true });
        return;
      }
      trash = await this.trashPath(p);
    } else if (await stands()) {
      // 0.6.5: the scan saw nothing here, and now something stands here: a file made while the chunks came, one a pass
      // without a scan never looked at, or another file this name also opens (a Windows 8.3 name). Never written over
      await discard();
      return unseen();
    }
    // the journal guards a replace (the old file moves to the trash first). A new file needs none: a crash before the
    // rename leaves only a .part (written again next time), after it the file is there and the next scan knows it
    if (trash) await this.journal({ id, op: "replace", target: relOf(this.root, abs), part: relOf(this.root, part), trash, sha256: want, item: { path: p, ...(d?.sha256 ? { sha256: d.sha256 } : {}), time: Date.now() } });
    if (trash && d) {
      await this.fs.rename(abs, join(this.root, trash));
      const moved = await this.fs.lstat(join(this.root, trash));
      // a rename changes ctime (NTFS does): after the move, compare what a rename keeps
      if (!sameStat(moved, { size: d.size, mtimeMs: d.mtimeMs, ino: d.ino })) {
        // edited between the check and the move: put it back and leave it to the next scan
        await this.fs.rename(join(this.root, trash), abs);
        await discard();
        await this.journalDone(id);
        report.skipped.push({ path: p, reason: "changed while syncing (left for the next scan)", retry: true });
        return;
      }
      this.bin({ trash, path: p, ...(d.sha256 ? { sha256: d.sha256 } : {}), chunks: d.chunks, time: Date.now() });
      this.notePlaces(join(this.root, trash), d.chunks);
    }
    try {
      await this.inside(dir);
      // 0.7: never over a file made there since the look above, a moment ago as it was
      if (this.fs.renameNew) await this.fs.renameNew(part, abs);
      else await this.fs.rename(part, abs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        if (trash) {
          await this.journalDone(id); // the old version is in the trash, and what stands here now is a new file
          this.index.delete(p);
        }
        await discard();
        return unseen();
      }
      if (trash) {
        try {
          await this.fs.rename(join(this.root, trash), abs); // the old file back in place
          this.trash.pop();
          await this.journalDone(id);
        } catch {
          // both failed: the journal stays open and the next open finishes or rolls it back
        }
      }
      await discard();
      throw e;
    }
    if (trash) {
      await this.fs.syncDir(dir);
      await this.journalDone(id);
      await this.coalesceTrash(p); // only once the replace is complete and durable
    } else this.unsynced(dir); // made durable once per folder, before the index that names the file is written
    if ((this.o.platform ?? process.platform) !== "win32") await this.fs.chmod(abs, v.exec ? 0o755 : 0o644);
    const st = await this.fs.lstat(abs);
    const entry = named({ type: "file", size: v.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, exec: v.exec, sha256: want, chunks: chunkList(v.chunks.map((c) => [c.len, hex(c.sha)]), want), vector: toHexRefs(v.vector) }, p, relOf(this.root, abs));
    this.index.set(p, entry);
    this.synced.set(v, entry); // in step: the next pass skips it
    // in this order, with nothing between: whoever asks for a chunk finds it here, or finds the file still expected
    this.notePlaces(abs, entry.chunks);
    if (come) this.downloads.delete(p);
    await this.clearParts(p);
    report.applied.push(p);
  }

  // ---------- chunks ----------

  /** A chunk by its SHA-256: from a file of the folder, from the trash, or from `fetch`; always checked. Serving a peer,
   * pass `local`: asking the network again from there could go round between peers forever. */
  async chunk(want: Uint8Array, len: number, o: { local?: boolean; /** 0.7: after what is asked for without it */ later?: boolean } = {}): Promise<Uint8Array | undefined> {
    const w = hex(want);
    for (const pl of this.placesOf(w)) {
      try {
        const fh = await this.fs.openRead(pl.file);
        try {
          const buf = Buffer.alloc(len);
          const n = await fh.read(buf, pl.at);
          if (n === len && hex(sha(buf)) === w) return buf;
        } finally {
          await fh.close();
        }
      } catch {
        // gone or changed: try the next place
      }
    }
    const fetch = this.o.fetch;
    if (o.local || !fetch) return undefined;
    const got = await this.window.run(() => fetch(want), o.later);
    return got && got.length === len && hex(sha(got)) === w ? got : undefined;
  }

  /** A chunk this replica holds, by SHA-256 alone - in a file or in the trash; what a peer asking for it gets. */
  async localChunk(want: Uint8Array): Promise<Uint8Array | undefined> {
    const first = this.placesOf(hex(want))[0];
    return first ? this.chunk(want, first.len, { local: true }) : undefined;
  }

  private places?: Map<string, { file: string; at: number; len: number }[]>;
  /** Where a chunk sits (files of the folder, then the trash), from a map built once and dropped when things move. */
  private placesCount = 0;
  private placesBuilt = 0;
  /** 0.6: the map is kept across passes and told of every file written or moved to the trash (a pass that brings one
   * file must not rebuild it for 100 000). A place that went stale costs nothing: every chunk read from one is checked
   * by its SHA-256 and the next place tried. Built again once the stale ones could outnumber the real ones. */
  private notePlaces(file: string, chunks: [number, string][], at = 0) {
    if (!this.places) return;
    for (const [len, s] of chunks) {
      const list = this.places.get(s);
      if (list) list.push({ file, at, len });
      else this.places.set(s, [{ file, at, len }]);
      at += len;
      this.placesCount++;
    }
    if (this.placesCount > 2 * this.placesBuilt + 1000) this.places = undefined;
  }
  private placesOf(w: string): { file: string; at: number; len: number }[] {
    if (!this.places) {
      this.placesCount = 0;
      const m = new Map<string, { file: string; at: number; len: number }[]>();
      const add = (file: string, chunks: [number, string][]) => {
        let at = 0;
        for (const [len, s] of chunks) {
          const list = m.get(s);
          if (list) list.push({ file, at, len });
          else m.set(s, [{ file, at, len }]);
          at += len;
        }
      };
      for (const [p, e] of this.index) add(this.at(p, e), e.chunks);
      for (const t of this.trash) add(join(this.root, t.trash), t.chunks);
      for (const [part, x] of this.parts) add(part, x.chunks);
      for (const l of m.values()) this.placesCount += l.length;
      this.placesBuilt = this.placesCount;
      this.places = m;
    }
    return this.places.get(w) ?? [];
  }

  // ---------- the journal (PLAN.md 8.3) ----------

  private async journal(e: JournalBegin) {
    await this.fs.appendDurable(STATE(this.stateDir, "journal"), new TextEncoder().encode(`${JSON.stringify({ ...e, state: "begin" })}\n`));
  }
  private async journalDone(id: string) {
    await this.fs.appendDurable(STATE(this.stateDir, "journal"), new TextEncoder().encode(`${JSON.stringify({ id, state: "done" })}\n`));
  }

  /** Finishes or rolls back what a crash left half done: never a missing file. */
  private async recover() {
    let text = "";
    try {
      text = new TextDecoder().decode(await this.fs.readFile(STATE(this.stateDir, "journal")));
    } catch {
      return;
    }
    const open = new Map<string, JournalBegin>();
    const begun: JournalBegin[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let e: JournalBegin & { state: string };
      try {
        e = JSON.parse(line);
      } catch {
        continue; // a torn last line
      }
      if (e.state === "begin") {
        open.set(e.id, e);
        begun.push(e);
      }
      else open.delete(e.id);
    }
    const exists = async (rel: string) => this.fs.lstat(join(this.root, rel)).then(() => true, () => false);
    for (const e of open.values()) {
      const target = join(this.root, e.target);
      if (await exists(e.target)) {
        if (e.part) await this.fs.rm(join(this.root, e.part));
        continue;
      }
      // the target is missing: the new file if it is whole, else the old one back from the trash
      let placed = false;
      if (e.part && (await exists(e.part)) && e.sha256) {
        const h = await this.hash(join(this.root, e.part));
        if (h && h.sha256 === e.sha256) {
          await this.fs.rename(join(this.root, e.part), target);
          placed = true;
        }
      }
      if (!placed && e.trash && (await exists(e.trash)) && e.op === "replace") {
        await this.fs.rename(join(this.root, e.trash), target);
      }
      if (e.part) await this.fs.rm(join(this.root, e.part));
    }
    // 0.6.6: a file moved to the trash by a pass that did not end (a crash before the trash list was written) stays a
    // trash item - listed, shown, and pruned in its time; before, it lay in .hromada-trash for ever, known to nobody
    const listed = new Set(this.trash.map((t) => t.trash));
    let found = false;
    for (const e of begun) {
      if (!e.item || !e.trash || listed.has(e.trash) || !(await exists(e.trash))) continue;
      this.trash.push({ trash: e.trash, path: e.item.path, ...(e.item.sha256 ? { sha256: e.item.sha256 } : {}), chunks: [], time: e.item.time });
      listed.add(e.trash);
      found = true;
    }
    if (found) await this.writeTrash(); // before the journal that names them is emptied
    await this.fs.writeDurable(STATE(this.stateDir, "journal"), new Uint8Array());
  }

  // ---------- trash retention (PLAN.md 12) ----------

  /** Removes trash older than `maxAgeMs` (default 30 days) at once. Returns what went. */
  pruneTrash(o: { maxAgeMs?: number; now?: number } = {}): Promise<string[]> {
    return this.exclusive(async () => {
      const now = o.now ?? Date.now();
      const maxAge = o.maxAgeMs ?? TRASH_KEEP_MS;
      const went = await this.clean((t) => now - t.time > maxAge);
      await this.writeTrash();
      return went;
    });
  }

  private clock = new SteadyClock();
  /** When the files this run moved to the trash went there, by a clock nobody sets. */
  private readonly binned = new WeakMap<TrashItem, number>();
  private tidied = Number.NEGATIVE_INFINITY;
  private bin(t: TrashItem) {
    this.trash.push(t);
    this.binned.set(t, this.clock.ran());
  }
  /** The clock was set ahead: what this run put in the trash before that is as old as it has been there, not as the two
   * clocks say. */
  private watchClock(): boolean {
    const now = this.clock.jumped();
    if (now === undefined) return false;
    for (const t of this.trash) {
      const at = this.binned.get(t);
      if (at !== undefined) t.from = now - (this.clock.ran() - at);
    }
    return true;
  }
  /** 0.7: deletes what has been in the trash for longer than `trashKeepMs` (30 days): every pass asks, a link does
   * between passes, and every six hours one does it. An item goes at the second look that finds it old, a day or more
   * after the first. */
  async tidy(): Promise<void> {
    const jumped = this.watchClock();
    if (this.closing || (!jumped && this.clock.ran() - this.tidied < TIDY_MS)) return;
    await this.exclusive(async () => {
      await this.cleanDue();
      await this.writeTrash();
    });
  }
  private async cleanDue() {
    const keep = this.o.trashKeepMs ?? TRASH_KEEP_MS;
    if (this.clock.ran() - this.tidied < TIDY_MS) return;
    this.tidied = this.clock.ran();
    if (keep === Number.POSITIVE_INFINITY) return;
    const now = this.clock.now();
    await this.clean((t, mtimeMs) => tooOld(t, mtimeMs, now, keep));
  }
  private async clean(old: (t: TrashItem, mtimeMs: number) => boolean): Promise<string[]> {
    const went: string[] = [];
    const keep = new Set<TrashItem>();
    const goes = new Map<TrashItem, boolean>(); // whether its file is there
    const stays = new Set<string>(); // two items may name one file (it was taken out, and another came to its place)
    for (const t of this.trash) {
      // by the list alone first: most items are young, and nothing of them is looked at on disk
      if (!old(t, 0)) {
        keep.add(t);
        stays.add(t.trash);
        continue;
      }
      const m = await inTrash(this.fs, this.root, t.trash, this.o.platform ?? process.platform);
      if (m !== undefined && old(t, m === "gone" ? 0 : m)) goes.set(t, m !== "gone");
      else {
        keep.add(t);
        stays.add(t.trash);
      }
    }
    for (const [t, there] of goes) {
      if (there && (stays.has(t.trash) || !(await removeFromTrash(this.fs, this.root, t.trash)))) keep.add(t);
      else went.push(t.trash);
    }
    if (went.length) {
      this.trash = this.trash.filter((t) => keep.has(t));
      this.places = undefined;
    }
    return went;
  }

  /** What the trash holds (newest last). */
  trashed(): readonly TrashItem[] {
    return this.trash;
  }
}

const missing = (c: Uint8Array) => Object.assign(new Error(`chunk ${hex(c).slice(0, 12)} not found here or at any peer`), { code: "missing_chunk" });
/** How the names of a path's parts begin. */
const partStem = (p: string) => `.${hex(sha(new TextEncoder().encode(p))).slice(0, 16)}`;
const relOf = (root: string, abs: string) => relative(root, abs).split(sep).join("/");

const sameRefs = (a: readonly HexRef[], b: readonly HexRef[]) => a.length === b.length && a.every((x, k) => x[0] === b[k]![0] && x[1] === b[k]![1] && x[2] === b[k]![2]);

/** How many new files are written at once. */
const PARALLEL_WRITES = 8;
/** 0.6.5: how many files of a folder are looked at (and, when changed, hashed) at once by a scan. */
const PARALLEL_READS = 8;

/** A Map that knows whether it changed since it was last written. */
class DirtyMap<K, V> extends Map<K, V> {
  dirty = true;
  override set(k: K, v: V): this {
    this.dirty = true;
    return super.set(k, v);
  }
  override delete(k: K): boolean {
    const had = super.delete(k);
    if (had) this.dirty = true;
    return had;
  }
  override clear(): void {
    this.dirty = true;
    super.clear();
  }
}

/** The same stat as the index has (a folder's entry is made again on every scan). */
const sameEntryStat = (a: DiskEntry, b: DiskEntry) => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.ctimeMs === b.ctimeMs && a.exec === b.exec && a.real === b.real;

/** A path from outside (a watcher, an editor) as the folder's paths are written: `/` separators, no `./` or leading
 * `/`, NFC. Undefined for one that leads out of the folder (`..`) or is absolute on another drive. */
export function normalizePath(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let p = raw.normalize("NFC").split("\\").join("/");
  if (/^[a-zA-Z]:/.test(p)) return undefined;
  const segs = p.split("/").filter((x) => x !== "" && x !== ".");
  if (segs.some((x) => x === "..")) return undefined;
  p = segs.join("/");
  return p;
}

/** With the state outside the folder: the folder must be there, at the same real path, and the same folder (device
 * and inode). Anything else pauses with `root_changed` - unless `confirm`, which takes it as a copy. On a file system
 * with no inode numbers (FAT), or a folder deleted and made again that got the same inode back, an empty folder
 * where the index knew files is caught by the mass-delete stop. */
async function rootCheck(fs: DiskFs, root: string, marker: Marker, confirm?: boolean) {
  let st: Awaited<ReturnType<DiskFs["lstat"]>>;
  try {
    st = await fs.lstat(root);
  } catch {
    throw new SyncError("root_changed", `${root} is not there (disk not mounted?): paused`);
  }
  if (!st.isDirectory()) throw new SyncError("root_changed", `${root} is not a folder: paused`);
  if (marker.rootPath && !confirm && (await fs.realpath(root)) !== marker.rootPath) throw new SyncError("root_changed", `${root} is ${await fs.realpath(root)} now, the state is of ${marker.rootPath}: paused`);
  const other = marker.root.ino && st.ino && (marker.root.ino !== st.ino || marker.root.dev !== st.dev);
  if (other && !confirm) throw new SyncError("root_changed", `${root} is another folder than the one synced (an unmounted disk's mount point, a restore?): paused; open it with confirmRoot if it really was replaced`);
  return st;
}

/** 0.6.6: this boot of the machine - Linux's boot id, elsewhere the minute it started. */
function bootMark(): string {
  try {
    return `id:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
  } catch {
    return `at:${Math.round((Date.now() - uptime() * 1000) / 60_000)}`;
  }
}
/** Two marks of one boot (a start time read twice may differ by a clock's adjustment: five minutes are allowed). */
const sameBoot = (a: string, b: string) => a === b || (a.startsWith("at:") && b.startsWith("at:") && Math.abs(Number(a.slice(3)) - Number(b.slice(3))) <= 5);

/** One process per folder: a lock file with the holder's pid; a stale one (its process is gone) is taken over. 0.6.6:
 * also one left by a boot before this one - after a restart, another program can have the pid it names, and the
 * folder stayed locked with nobody holding it. The boot is kept beside the lock (`lock.boot`): the lock itself stays a
 * bare pid, which is what replicas before 0.6.6 read. */
async function lock(fs: DiskFs, stateDir: string) {
  const file = STATE(stateDir, "lock");
  const boot = STATE(stateDir, "lock.boot");
  for (let i = 0; i < 2; i++) {
    if (await fs.createExclusive(file, new TextEncoder().encode(String(process.pid)))) {
      await fs.writeDurable(boot, new TextEncoder().encode(bootMark()));
      return;
    }
    let pid = 0;
    try {
      pid = Number(new TextDecoder().decode(await fs.readFile(file)));
    } catch {
      continue;
    }
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === "EPERM";
    }
    const theirs = alive ? await fs.readFile(boot).then((b) => new TextDecoder().decode(b).trim(), () => "") : "";
    if (alive && (!theirs || sameBoot(theirs, bootMark()))) throw new SyncError("locked", `another process (${pid}) runs this folder`);
    await fs.rm(boot);
    await fs.rm(file);
  }
  throw new SyncError("locked", "could not take the folder's lock");
}
