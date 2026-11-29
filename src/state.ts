// The state of a folder as a pure function of the set of valid records (SPEC.md section 5): who may write, which
// records count, the heads of every path, conflicts and their copies, and the resulting view. Nothing here depends on
// the order records arrived in, so replicas holding the same set compute the same state.
import { createHash } from "node:crypto";
import { Writer, compareBytes, hex } from "./enc.js";
import { RIGHTS, type Ref, type SyncRecord } from "./record.js";
import { actorKey, compare, merge, refKey } from "./vector.js";

/** A valid record as a replica holds it. */
export interface Held {
  rec: SyncRecord;
  bytes: Uint8Array;
  /** SHA-256 of `bytes`, the last tie-breaker between heads. */
  hash: Uint8Array;
}

export interface Folder {
  folderId: Uint8Array;
  /** The genesis owner's principal (hex). */
  owner: string;
  /** Verified device bindings; a replica without one is its own principal. */
  principalOf?: (replicaId: Uint8Array) => string;
}

export interface Content {
  type: "file" | "dir";
  size: number;
  mtime: number;
  exec: boolean;
  sha256?: Uint8Array;
  chunks: { len: number; sha: Uint8Array }[];
}

/** A head of a path: a record (or a virtual copy) no other version dominates. */
export interface Head {
  held?: Held;
  /** The version whose content this is: the record itself, or a resolve's winner. */
  origin: Ref;
  vector: Ref[];
  /** undefined: deleted. */
  content?: Content;
  virtual?: boolean;
}

export interface Entry extends Content {
  path: string;
  /** The merge of all heads. */
  vector: Ref[];
  origin: Ref;
  /** A conflict copy nobody has recorded yet. */
  virtual?: boolean;
}

export interface Conflict {
  path: string;
  heads: Head[];
  winner: Head;
  /** Losing heads with file content and the paths of their copies. */
  copies: { path: string; head: Head }[];
}

export interface Policy {
  owners: Set<string>;
  writers: Set<string>;
  /** Effective cutoff limit per actor key (only where an owner published one). */
  cutoffs: Map<string, number>;
  /** Close limit per actor key. */
  closes: Map<string, number>;
}

export interface State {
  policy: Policy;
  /** recordKey -> held records accepted (more than one only for an equivocating actor). */
  accepted: Set<Held>;
  heads: Map<string, Head[]>;
  conflicts: Map<string, Conflict>;
  view: Map<string, Entry>;
}

const enc = new TextEncoder();
const isData = (k: SyncRecord["kind"]) => k === "put" || k === "delete" || k === "resolve";

export function principalOf(f: Folder, replicaId: Uint8Array): string {
  return f.principalOf?.(replicaId) ?? hex(replicaId);
}

/** SPEC 5.2: owners, writers, cutoffs and closes, iterated to a fixed point. */
export function computePolicy(f: Folder, all: readonly Held[]): { policy: Policy; ok: (h: Held) => boolean } {
  const closes = new Map<string, number>();
  for (const h of all)
    if (h.rec.kind === "close") {
      const k = actorKey(h.rec);
      closes.set(k, Math.min(closes.get(k) ?? Number.POSITIVE_INFINITY, h.rec.limit ?? 0));
    }
  let policy: Policy = { owners: new Set([f.owner]), writers: new Set([f.owner]), cutoffs: new Map(), closes };
  const within = (p: Policy, r: SyncRecord) => {
    const k = actorKey(r);
    const cut = p.cutoffs.get(k);
    if (cut !== undefined && r.counter > cut) return false;
    const close = p.closes.get(k);
    if (close !== undefined && r.counter > close && r.kind !== "close") return false;
    return true;
  };
  const okIn = (p: Policy, h: Held): boolean => {
    const r = h.rec;
    if (r.kind === "close") return true;
    if (!within(p, r)) return false;
    const who = principalOf(f, r.replicaId);
    return r.kind === "acl" ? p.owners.has(who) : p.writers.has(who);
  };
  const acls = all.filter((h) => h.rec.kind === "acl");
  const cuts = all.filter((h) => h.rec.kind === "cutoff");
  for (let round = 0; round < 64; round++) {
    const owners = new Set([f.owner]);
    const writers = new Set([f.owner]);
    for (const h of acls) {
      if (!okIn(policy, h)) continue;
      const subject = hex(h.rec.subject!);
      const rights = h.rec.rights ?? 0;
      if (rights & RIGHTS.owner) owners.add(subject);
      if (rights & (RIGHTS.write | RIGHTS.owner)) writers.add(subject);
    }
    for (const o of owners) writers.add(o);
    const byOwner = new Set<string>();
    const limits = new Map<string, number>();
    for (const h of cuts) {
      const r = h.rec;
      const author = principalOf(f, r.replicaId);
      if (!within(policy, r) || !writers.has(author)) continue;
      const target = { replicaId: r.subject!, epoch: r.subjectEpoch! };
      if (author === principalOf(f, target.replicaId)) continue; // nobody extends their own window
      const k = actorKey(target);
      if (owners.has(author)) byOwner.add(k);
      limits.set(k, Math.max(limits.get(k) ?? 0, r.limit ?? 0));
    }
    const cutoffs = new Map([...limits].filter(([k]) => byOwner.has(k)));
    const next: Policy = { owners, writers, cutoffs, closes };
    const same = eqSet(owners, policy.owners) && eqSet(writers, policy.writers) && eqMap(cutoffs, policy.cutoffs);
    policy = next;
    if (same) break;
  }
  return { policy, ok: (h) => okIn(policy, h) };
}

const eqSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const eqMap = (a: Map<string, number>, b: Map<string, number>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

function contentOf(r: SyncRecord): Content | undefined {
  if (r.kind === "delete") return undefined;
  return { type: r.type!, size: r.size ?? 0, mtime: r.mtime ?? 0, exec: !!r.exec, ...(r.sha256 ? { sha256: r.sha256 } : {}), chunks: r.chunks ?? [] };
}

/** Content identity for SPEC 5.3: type, size, flags and sha256 (mtime does not count). */
export function contentKey(c: Content | undefined): string {
  if (!c) return "deleted";
  return c.type === "dir" ? "dir" : `file:${c.size}:${c.exec ? 1 : 0}:${hex(c.sha256!)}`;
}

const rank = (c: Content | undefined) => (!c ? 1 : c.type === "dir" ? 3 : 2);

/** SPEC 5.4: the order of heads; positive when `a` wins over `b`. */
export function compareHeads(a: Head, b: Head): number {
  return (
    rank(a.content) - rank(b.content) ||
    (a.content?.mtime ?? 0) - (b.content?.mtime ?? 0) ||
    compareBytes(a.origin.replicaId, b.origin.replicaId) ||
    compareBytes(a.origin.epoch, b.origin.epoch) ||
    a.origin.counter - b.origin.counter ||
    compareBytes(a.held?.hash ?? new Uint8Array(), b.held?.hash ?? new Uint8Array())
  );
}

const writeRef = (w: Writer, r: Ref) => w.raw(r.replicaId).raw(r.epoch).uint(r.counter);

/** SPEC 5.4: where the conflict copy of `origin` (a losing version of `path`) lives. */
export function copyPath(folderId: Uint8Array, path: string, origin: Ref, mtime: number): string {
  const w = new Writer().raw(enc.encode("hromada-sync/1 copy")).raw(new Uint8Array([0])).raw(folderId).string(path);
  const id = hex(new Uint8Array(createHash("sha256").update(writeRef(w, origin).done()).digest())).slice(0, 6);
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const d = new Date(mtime);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const t = `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  return `${dir}${stem}.sync-conflict-${t}-${id}${ext}`;
}

/** The maximal versions: none dominated by another; equal vectors all stay. */
function maximal(versions: Head[]): Head[] {
  return versions.filter((v) => !versions.some((w) => w !== v && compare(v.vector, w.vector) === "before"));
}

function settle(f: Folder, path: string, heads: Head[]): { entry?: Entry; conflict?: Conflict } {
  const sorted = [...heads].sort((a, b) => compareHeads(b, a));
  const winner = sorted[0]!;
  const vector = merge(...heads.map((h) => h.vector));
  const entry: Entry | undefined = winner.content ? { path, ...winner.content, vector, origin: winner.origin, ...(winner.virtual ? { virtual: true } : {}) } : undefined;
  const keys = new Set(heads.map((h) => contentKey(h.content)));
  if (keys.size === 1) return entry ? { entry } : {};
  const copies: Conflict["copies"] = [];
  const seen = new Set<string>();
  for (const h of sorted.slice(1)) {
    if (h.content?.type !== "file") continue;
    const p = copyPath(f.folderId, path, h.origin, h.content.mtime);
    if (seen.has(p)) continue;
    seen.add(p);
    copies.push({ path: p, head: h });
  }
  return { ...(entry ? { entry } : {}), conflict: { path, heads, winner, copies } };
}

/** The whole state of a folder from the records a replica holds. */
export function computeState(f: Folder, all: readonly Held[]): State {
  const { policy, ok } = computePolicy(f, all);
  const accepted = new Set(all.filter(ok));
  const byPath = new Map<string, Head[]>();
  for (const h of accepted) {
    const r = h.rec;
    if (!isData(r.kind)) continue;
    const origin: Ref = r.kind === "resolve" ? r.winner! : { replicaId: r.replicaId, epoch: r.epoch, counter: r.counter };
    const head: Head = { held: h, origin, vector: r.vector!, ...(r.kind === "delete" ? {} : { content: contentOf(r)! }) };
    const list = byPath.get(r.path!);
    if (list) list.push(head);
    else byPath.set(r.path!, [head]);
  }
  const heads = new Map<string, Head[]>();
  for (const [p, vs] of byPath) heads.set(p, maximal(vs));

  const view = new Map<string, Entry>();
  const conflicts = new Map<string, Conflict>();
  const virtual: { path: string; head: Head }[] = [];
  for (const [p, hs] of heads) {
    const s = settle(f, p, hs);
    if (s.entry) view.set(p, s.entry);
    if (s.conflict) {
      conflicts.set(p, s.conflict);
      virtual.push(...s.conflict.copies);
    }
  }
  // a virtual copy has an empty vector: any real record of its path supersedes it
  for (const c of virtual) {
    if (heads.has(c.path)) continue;
    const head: Head = { origin: c.head.origin, vector: [], content: c.head.content!, virtual: true };
    const prev = view.get(c.path);
    if (!prev || compareHeads(head, { origin: prev.origin, vector: [], content: prev }) > 0) view.set(c.path, { path: c.path, ...head.content!, vector: [], origin: head.origin, virtual: true });
  }
  return { policy, accepted, heads, conflicts, view };
}

/** A digest of a view: equal for replicas that agree on every path, content and vector. */
export function viewDigest(view: Map<string, Entry>): string {
  const h = createHash("sha256");
  for (const p of [...view.keys()].sort()) {
    const e = view.get(p)!;
    h.update(`${p}\0${contentKey(e)}\0${e.mtime}\0${e.virtual ? 1 : 0}\0${e.vector.map(refKey).join(",")}\0${refKey(e.origin)}\n`);
  }
  return h.digest("hex");
}
