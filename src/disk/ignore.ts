// Ignore rules (PLAN.md 8): built-in ones, the synced `.hromada-ignore` and the machine-only `.hromada/ignore.local`,
// a gitignore subset - `#` comments, `*`, `?`, `**`, a trailing `/` for folders only, a leading `/` to anchor at the
// top, `!` to take a pattern back. The last matching rule wins, as in git.
import { PART_SUFFIX, STATE_DIR, TRASH_DIR, reserved } from "./paths.js";

export const BUILT_IN = [`/${STATE_DIR}/`, `/${TRASH_DIR}/`, `*${PART_SUFFIX}`, ".DS_Store", "Thumbs.db", "desktop.ini"];

interface Rule {
  re: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

function globToRe(pattern: string, anchored: boolean): RegExp {
  // "**/" said twice in a row says it once (and a row of them would take the matcher exponential time)
  const glob = pattern.replace(/(?:\*\*\/){2,}/g, "**/");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" any folders, "**" anything
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i++;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`);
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
    this.rules.push({ re: globToRe(l, anchored), negate, dirOnly });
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
    for (const r of this.rules) if ((!r.dirOnly || isDir) && r.re.test(path)) hit = !r.negate;
    return hit;
  }
}

/** Whether `path` is one of `own` or inside one (case-insensitive). */
export function ownPath(path: string, own: readonly string[]): boolean {
  const p = path.toLowerCase();
  return own.some((o) => p === o || p.startsWith(o + "/"));
}
