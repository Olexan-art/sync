// Stage 0.6: a watcher (PLAN.md 8). It only says which paths changed; the pass itself is sync({ paths }), so whatever a
// watcher misses a full scan still finds (run one now and then, and at start).
//   - events on sync's own paths (the state, the trash, a file being received) are dropped before the debounce: the
//     pass's own writes must not start another pass for ever;
//   - 1 s of quiet, at most 10 s, then one pass for everything that changed;
//   - an event without a name, or too many paths at once, is a full scan;
//   - a folder whose own entry changed only because something in it did (its mtime) is not walked again when that
//     something is in the batch already;
//   - when the system cannot watch (ENOSPC: Linux's inotify watches used up, EMFILE, a disk that does not support it) -
//     at start or later, a new subfolder can use up the last watch - it falls back to a full scan every `fallbackMs`
//     and says why;
//   - 0.6.5: a batch whose pass failed, and a file that could not be read just then (another program holds it), is not
//     forgotten: it is tried again, less and less often. Only a pass the folder itself paused (a mass change, a disk not
//     there) waits for the next event or for the person;
//   - 0.7.2: on macOS all watchers of a process share one stream of events, made anew each time one of them starts or
//     stops; a change made just then is never named. So each start and stop is followed, `settleMs` later, by one full
//     scan of every folder that is watched here.
import { watch as fsWatch } from "node:fs";
import { normalizePath, type SyncFolder, type SyncReport } from "./folder.js";
import { SyncError } from "../replica.js";

export interface WatchOptions {
  /** Quiet time before a pass (ms, default 1000). */
  debounceMs?: number;
  /** A pass at least this often while changes keep coming (ms, default 10000). */
  maxWaitMs?: number;
  /** Without a working watcher: a full scan this often (ms, default 60000). */
  fallbackMs?: number;
  /** One full scan this long after this watcher starts, or another one in the process starts or stops, for a change the
   * system did not name just then (ms; default 2000 on macOS; 0, no such scan, elsewhere). */
  settleMs?: number;
  /** Over this many paths in one batch: a full scan instead (default 5000). */
  maxPaths?: number;
  /** What a batch does (default: `folder.sync({ paths })`; a link passes its own syncNow). `paths` undefined: a full
   * scan. */
  onChange?: (paths: string[] | undefined) => Promise<unknown>;
  /** Told when the watcher cannot work and the fallback starts, and when a pass fails. */
  onError?: (e: Error) => void;
  /** For tests: the `fs.watch` to use. */
  watch?: typeof fsWatch;
}

export interface FolderWatcher {
  /** Whether a system watcher runs (false: the timed full scan does). */
  readonly watching: boolean;
  close(): Promise<void>;
}

/** What each running watcher does when one of them starts or stops. */
const live = new Set<() => void>();

/** Watches a synced folder and runs a pass for what changed. */
export function watchFolder(folder: SyncFolder, o: WatchOptions = {}): FolderWatcher {
  const debounceMs = o.debounceMs ?? 1000;
  const maxWaitMs = o.maxWaitMs ?? 10_000;
  const fallbackMs = o.fallbackMs ?? 60_000;
  const maxPaths = o.maxPaths ?? 5000;
  const settleMs = o.settleMs ?? (process.platform === "darwin" ? 2000 : 0);
  const onChange = o.onChange ?? ((paths) => folder.sync(paths ? { paths } : {}));
  const pending = new Set<string>();
  let all = false;
  let first = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fallback: ReturnType<typeof setInterval> | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let closed = false;
  let busy = false;
  let w: ReturnType<typeof fsWatch> | undefined;
  const state = { watching: false };
  let retryMs = 0;

  /** What a pass did not get through goes into the next batch; `soon`: and that batch does not wait for an event. */
  const again = (paths: string[] | undefined, soon: boolean) => {
    if (closed) return;
    if (paths) for (const p of paths) pending.add(p);
    else all = true;
    if (!soon || timer || fallback) return; // an event's own batch, or the timed full scan, takes it along
    retryMs = Math.min(retryMs ? retryMs * 2 : debounceMs, fallbackMs);
    timer = setTimeout(run, retryMs);
    timer.unref?.();
  };

  const run = () => {
    timer = undefined;
    if (closed || (!all && !pending.size)) return;
    const paths = all || pending.size > maxPaths ? undefined : narrow([...pending], folder);
    pending.clear();
    all = false;
    first = 0;
    busy = true;
    running = running
      .then(() => onChange(paths))
      .then((r) => {
        const left = ((r as SyncReport | undefined)?.skipped ?? []).filter((s) => s.retry).map((s) => s.path);
        if (left.length) again(left, true);
        else retryMs = 0;
      })
      .catch((e) => {
        again(paths, !(e instanceof SyncError));
        o.onError?.(e as Error);
      })
      .finally(() => {
        busy = false;
      });
  };
  const schedule = () => {
    const now = Date.now();
    if (!first) first = now;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, Math.min(debounceMs, first + maxWaitMs - now)));
    timer.unref?.();
  };
  const event = (name: string | Buffer | null) => {
    if (closed) return;
    if (name === null || name === undefined) {
      all = true; // the system did not say what: look at everything
      return schedule();
    }
    const p = normalizePath(String(name));
    if (p === undefined || folder.isOwnPath(p)) return; // sync's own writes: never a pass
    if (p === "") all = true;
    else pending.add(p);
    schedule();
  };
  /** One scan `settleMs` from now; asked again before it came, it is still one. */
  const settleSoon = () => {
    if (settle) clearTimeout(settle);
    settle = setTimeout(() => {
      settle = undefined;
      if (closed) return;
      all = true;
      schedule(); // with whatever events wait already: one pass
    }, settleMs);
    settle.unref?.();
  };
  const leave = () => {
    if (settle) clearTimeout(settle);
    settle = undefined;
    live.delete(settleSoon);
  };
  const degrade = (e: unknown) => {
    if (closed || fallback) return;
    try {
      w?.close();
    } catch {
      // already gone
    }
    w = undefined;
    leave(); // the timed full scan does its work
    for (const f of live) f();
    state.watching = false;
    const code = (e as NodeJS.ErrnoException)?.code ?? "error";
    const why =
      code === "ENOSPC"
        ? "the system ran out of file watches (Linux: raise fs.inotify.max_user_watches, e.g. sysctl fs.inotify.max_user_watches=524288)"
        : code === "EMFILE"
          ? "too many open files for a watcher (raise the open-file limit)"
          : `the folder cannot be watched (${(e as Error)?.message ?? code})`;
    o.onError?.(Object.assign(new Error(`watcher stopped: ${why}; a full scan runs every ${Math.round(fallbackMs / 1000)} s instead`), { code: `watch_${code}`, cause: e }));
    fallback = setInterval(() => {
      if (busy) return; // a full scan longer than the interval: never a queue of them
      all = true;
      run();
    }, fallbackMs);
    fallback.unref?.();
    all = true; // whatever happened while it broke
    schedule();
  };

  try {
    w = (o.watch ?? fsWatch)(folder.root, { recursive: true, persistent: false }, (_type, name) => event(name));
    w.on("error", degrade); // later too: a new subfolder can use up the last watch
    state.watching = true;
    if (settleMs > 0) live.add(settleSoon);
    for (const f of live) f();
  } catch (e) {
    degrade(e);
  }

  return {
    get watching() {
      return state.watching;
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      leave();
      if (fallback) clearInterval(fallback);
      try {
        w?.close();
      } catch {
        // already gone
      }
      if (w) for (const f of live) f();
      w = undefined;
      await running;
    },
  };
}

/** A batch of event paths, without folders that only changed because something in them did: a folder the index knows as
 * a folder, still a folder, with a path inside it in the batch, is not walked again (its children are looked at).
 * A folder that is new, gone, or changed alone stays in, and is walked. */
export function narrow(paths: string[], folder: { indexed(p: string): "file" | "dir" | undefined }): string[] {
  // every folder that has a path of the batch inside it, in one pass over the batch
  const above = new Set<string>();
  for (const q of paths) for (let i = q.indexOf("/"); i > 0; i = q.indexOf("/", i + 1)) above.add(q.slice(0, i));
  return paths.filter((p) => !(above.has(p) && folder.indexed(p) === "dir"));
}
