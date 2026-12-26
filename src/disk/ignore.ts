// Ignore rules (PLAN.md 8): built-in ones, the synced `.hromada-ignore` and the machine-only `.hromada/ignore.local`,
// a gitignore subset - `#` comments, `*`, `?`, `**`, a trailing `/` for folders only, a leading `/` to anchor at the
// top, `!` to take a pattern back. The last matching rule wins, as in git.
import { PART_SUFFIX, STATE_DIR, TRASH_DIR, reserved } from "./paths.js";

export const BUILT_IN = [`/${STATE_DIR}/`, `/${TRASH_DIR}/`, `*${PART_SUFFIX}`, ".DS_Store", "Thumbs.db", "desktop.ini"];

interface Rule {
  match: (path: string) => boolean;
  negate: boolean;
  dirOnly: boolean;
}

// 0.7: a pattern is matched in time that grows with its length times the path's length, whatever it is. Before, every
// pattern was a regular expression, and one with several "*" (*a*a*a*a*a*b) against a long name took seconds, or
// for ever - in a file that is synced to everyone. A pattern with one wildcard still is a regular expression (it has
// nowhere to go back to); the others walk the path once, holding every place of the pattern the path may be at.
type Token =
  | { t: "is"; c: string } // this very character
  | { t: "one" } // "?": one character, not "/"
  | { t: "some" } // "*": any number of them
  | { t: "any" } // "**": anything
  | { t: "dirs" } // "**/": any folders, or none - steps into "in", or over it
  | { t: "in" }; // ... in those folders, until a "/"

function tokens(pattern: string): Token[] {
  // "**/" said twice in a row says it once
  const glob = pattern.replace(/(?:\*\*\/){2,}/g, "**/");
  const out: Token[] = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out.push({ t: "dirs" }, { t: "in" });
        i += 2;
      } else {
        out.push({ t: "any" });
        i++;
      }
    } else out.push(c === "*" ? { t: "some" } : c === "?" ? { t: "one" } : { t: "is", c });
  }
  return out;
}

/** "**" does not go over a line break (as "." in a regular expression, which it was). */
const lineBreak = (c: string) => c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029";

/** Whether a whole path matches a pattern: from its start, or (not anchored) from after any "/". */
export function globMatcher(pattern: string, anchored: boolean): (path: string) => boolean {
  const ts = tokens(pattern);
  const wild = ts.filter((x) => x.t === "some" || x.t === "any" || x.t === "dirs");
  if (!wild.length || (wild.length === 1 && (anchored || wild[0]!.t === "some"))) {
    const re = ts.map((x) => (x.t === "is" ? x.c.replace(/[.+^$|{}()[\]\\*?]/g, "\\$&") : x.t === "one" ? "[^/]" : x.t === "some" ? "[^/]*" : x.t === "any" ? ".*" : x.t === "dirs" ? "(?:.*/)?" : "")).join("");
    const r = new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`);
    return (path) => r.test(path);
  }
  const n = ts.length;
  const least = ts.filter((x) => x.t === "is" || x.t === "one").length;
  // the longest run of plain characters has to be in the path as it is: most paths are told apart by that
  const runs = ts.map((x) => (x.t === "is" ? x.c : "\0*")).join("").split(/(?:\0\*)+/);
  const run = runs.reduce((x, y) => (y.length > x.length ? y : x));
  const end = runs[runs.length - 1]!;
  return (path) => {
    if (path.length < least || !path.includes(run) || !path.endsWith(end)) return false;
    // at[k]: the path so far may be matched by the first k tokens
    let at = new Uint8Array(n + 1);
    let next = new Uint8Array(n + 1);
    // the tokens that may match nothing are stepped over
    const over = (s: Uint8Array) => {
      let some = false;
      for (let k = 0; k <= n; k++) {
        if (!s[k]) continue;
        some = true;
        const t = ts[k]?.t;
        if (t === "some" || t === "any") s[k + 1] = 1;
        else if (t === "dirs") s[k + 1] = s[k + 2] = 1;
      }
      return some;
    };
    at[0] = 1;
    over(at);
    for (let i = 0; i < path.length; i++) {
      const c = path[i]!;
      next.fill(0);
      for (let k = 0; k < n; k++) {
        if (!at[k]) continue;
        const x = ts[k]!;
        if (x.t === "is" ? x.c === c : x.t === "one" && c !== "/") next[k + 1] = 1;
        else if (x.t === "some" ? c !== "/" : x.t === "any" && !lineBreak(c)) next[k] = 1;
        else if (x.t === "in") {
          if (!lineBreak(c)) next[k] = 1;
          if (c === "/") next[k + 1] = 1;
        }
      }
      if (!anchored && c === "/") next[0] = 1;
      if (!over(next) && anchored) return false;
      [at, next] = [next, at];
    }
    return at[n] === 1;
  };
}

export class Ignore {
  private rules: Rule[] = [];
  /** Paths (posix, relative to the root) that are sync's own here besides the reserved names: the state folder when
   * `stateDir` lies inside the synced folder. Matched case-insensitively, like the reserved names. */
  own: string[] = [];
  constructor(...sources: string[]) {
    for (const p of BUILT_IN) this.add(p);
    for (const text of sources) for (const line of text.split(/\r?\n/)) this.add(line);
  }
  private add(line: string) {
    let l = line.trim();
    if (!l || l.startsWith("#")) return;
    const negate = l.startsWith("!");
    if (negate) l = l.slice(1);
    const dirOnly = l.endsWith("/");
    if (dirOnly) l = l.slice(0, -1);
    const anchored = l.startsWith("/") || l.includes("/");
    if (l.startsWith("/")) l = l.slice(1);
    if (!l) return;
    this.rules.push({ match: globMatcher(l, anchored), negate, dirOnly });
  }
  /** Whether `path` (or a folder above it) is ignored. */
  ignored(path: string, isDir: boolean): boolean {
    if (reserved(path) || ownPath(path, this.own)) return true; // sync's own files: no rule (not even a "!" in a synced .hromada-ignore) takes them back
    const segs = path.split("/");
    for (let i = 1; i < segs.length; i++) if (this.match(segs.slice(0, i).join("/"), true)) return true;
    return this.match(path, isDir);
  }
  private match(path: string, isDir: boolean): boolean {
    let hit = false;
    for (const r of this.rules) if ((!r.dirOnly || isDir) && r.match(path)) hit = !r.negate;
    return hit;
  }
}

/** Whether `path` is one of `own` or inside one (case-insensitive). */
export function ownPath(path: string, own: readonly string[]): boolean {
  const p = path.toLowerCase();
  return own.some((o) => p === o || p.startsWith(o + "/"));
}
