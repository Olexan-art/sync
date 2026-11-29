// Version vectors (SPEC.md 5.1): `{actor: counter}` with an actor = (replicaId, epoch). Kept as the canonical sorted
// Ref list of the record format; compared and merged through a Map keyed by the actor's hex.
import { hex } from "./enc.js";
import { sortVector, type Ref } from "./record.js";

export type Order = "equal" | "before" | "after" | "concurrent";

/** The map key of an actor. */
export const actorKey = (r: { replicaId: Uint8Array; epoch: Uint8Array }): string => hex(r.replicaId) + hex(r.epoch);
/** The map key of a record or version: actor and counter. */
export const refKey = (r: Ref): string => `${actorKey(r)}:${r.counter}`;

const toMap = (v: readonly Ref[]): Map<string, number> => new Map(v.map((r) => [actorKey(r), r.counter]));

/** How `a` relates to `b`: "before" means b dominates a. */
export function compare(a: readonly Ref[], b: readonly Ref[]): Order {
  const ma = toMap(a);
  const mb = toMap(b);
  let less = false;
  let more = false;
  for (const [k, x] of ma) {
    const y = mb.get(k) ?? 0;
    if (x > y) more = true;
    else if (x < y) less = true;
  }
  for (const [k, y] of mb) if (!ma.has(k) && y > 0) less = true;
  if (less && more) return "concurrent";
  if (less) return "before";
  if (more) return "after";
  return "equal";
}

/** The larger counter of every actor, in canonical order. */
export function merge(...vs: readonly (readonly Ref[])[]): Ref[] {
  const m = new Map<string, Ref>();
  for (const v of vs)
    for (const r of v) {
      const k = actorKey(r);
      const cur = m.get(k);
      if (!cur || r.counter > cur.counter) m.set(k, { replicaId: r.replicaId, epoch: r.epoch, counter: r.counter });
    }
  return sortVector([...m.values()]);
}

/** `v` with `actor` set to `counter` (the author's entry of a new version). */
export function bump(v: readonly Ref[], actor: { replicaId: Uint8Array; epoch: Uint8Array }, counter: number): Ref[] {
  return merge(v, [{ replicaId: actor.replicaId, epoch: actor.epoch, counter }]);
}
