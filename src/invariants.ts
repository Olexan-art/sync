// Structural invariants of a computed state, checked by the tests after every step (and by the fuzz of stage 0.2).
// Each returns a list of broken rules; an empty list means the state is sound.
import { compare } from "./vector.js";
import { contentKey, copyPath, type Folder, type State } from "./state.js";
import { actorKey } from "./vector.js";

export function checkInvariants(f: Folder, st: State): string[] {
  const out: string[] = [];
  for (const [path, hs] of st.heads) {
    if (!hs.length) out.push(`${path}: a path without heads`);
    for (const a of hs) for (const b of hs) if (a !== b && compare(a.vector, b.vector) === "before") out.push(`${path}: a dominated version is a head`);
    const keys = new Set(hs.map((h) => contentKey(h.content)));
    if (keys.size > 1 !== st.conflicts.has(path)) out.push(`${path}: conflict state does not match its heads`);
  }
  for (const [path, c] of st.conflicts) {
    if (!c.heads.includes(c.winner)) out.push(`${path}: the winner is not a head`);
    const v = st.view.get(path);
    if (c.winner.content && contentKey(v ? { ...v } : undefined) !== contentKey(c.winner.content)) out.push(`${path}: the view does not show the winner`);
    for (const x of c.copies) {
      if (x.path !== copyPath(f.folderId, path, x.head.origin, x.head.content!.mtime)) out.push(`${path}: a copy path is not the deterministic one`);
      // the copy exists unless a real record of its path superseded it
      if (!st.view.has(x.path) && !st.heads.has(x.path)) out.push(`${path}: the copy ${x.path} is missing`);
    }
  }
  for (const h of st.accepted) {
    const k = actorKey(h.rec);
    const cut = st.policy.cutoffs.get(k);
    if (cut !== undefined && h.rec.counter > cut && h.rec.kind !== "close") out.push(`accepted past a cutoff: ${k}:${h.rec.counter}`);
    const close = st.policy.closes.get(k);
    if (close !== undefined && h.rec.counter > close && h.rec.kind !== "close") out.push(`accepted past a close: ${k}:${h.rec.counter}`);
  }
  return out;
}
