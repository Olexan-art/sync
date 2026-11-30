// The state of a folder as a pure function of the set of valid records (SPEC.md section 5): who may write, which
// records count, the heads of every path, conflicts and their copies, and the resulting view. Nothing here depends on
// the order records arrived in, so replicas holding the same set compute the same state.
import { createHash } from "node:crypto";
import { Writer, compareBytes, hex } from "./enc.js";
import { RIGHTS, resolutionId, type Ref, type SyncRecord, type VRef } from "./record.js";
import { actorKey, compare, merge, refKey } from "./vector.js";
import { leafHash } from "./merkle.js";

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
  /** The exact version whose content this is: the record itself, or a resolve's winner. */
  origin: VRef;
  vector: Ref[];
  /** undefined: deleted. */
  content?: Content;
  virtual?: boolean;
  /** A version of a forked actor past the fork (SPEC 5.3): only a resolve naming it settles it. */
  fork?: boolean;
}

export interface Entry extends Content {
  path: string;
  /** The merge of all heads. */
  vector: Ref[];
  origin: VRef;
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
  /** Current owners: the genesis owner and those it made owners and did not demote. */
  owners: Set<string>;
  /** Everyone ever given write (or owner); write is taken away by revocation, never by forgetting a grant. */
  writers: Set<string>;
  /** Principals whose write right was taken away (a current `acl` of theirs without write). */
  revoked: Set<string>;
  /** Former owners (demoted by the genesis owner): their `acl` records count only within their window. */
  demoted: Set<string>;
  /** How far the records of each actor of a revoked or demoted principal count (absent: none of them). */
  cutoffs: Map<string, number>;
  /** Who may read the folder's records and chunks: owners, and principals whose current acl gives read, write or owner. */
  readers: Set<string>;
  /** Rounds the fixed point took (it always converges: what it accepts and every limit only grow). */
  rounds: number;
}

export interface State {
  policy: Policy;
  /** recordKey -> held records accepted (more than one only for an equivocating actor). */
  accepted: Set<Held>;
  heads: Map<string, Head[]>;
  conflicts: Map<string, Conflict>;
  view: Map<string, Entry>;
  /** Actors with two different records under one id (clones), and the first counter where they differ. */
  forks: Map<string, number>;
  /** Per actor: how far its records count here (contiguous and with its epoch chain complete; SPEC 5.0). */
  usable: Map<string, number>;
  /** Internal, for an update of one path (addData): every accepted version per path, the exact records named as parents
   * by accepted resolves, and accepted records by their exact id. */
  versions: Map<string, Head[]>;
  named: Set<string>;
  /** The exact records accepted resolves name as their winner (an origin a path reads when the record arrives). */
  winners: Set<string>;
  byExact: Map<string, Held>;
}

const enc = new TextEncoder();
const isData = (k: SyncRecord["kind"]) => k === "put" || k === "delete" || k === "resolve";

export function principalOf(f: Folder, replicaId: Uint8Array): string {
  return f.principalOf?.(replicaId) ?? hex(replicaId);
}

/** The current versions among acl records about one subject: those no other one dominates. */
function aclHeads(hs: readonly Held[]): Held[] {
  return hs.filter((x) => !hs.some((y) => y !== x && compare(x.rec.vector!, y.rec.vector!) === "before"));
}

/**
 * SPEC 5.2: owners, writers, revocations and cutoffs.
 * - Owner status is the genesis owner's alone to give and take; other owners manage plain writers only. So owners
 *   cannot revoke each other, and nothing here can go round in a circle.
 * - Then a fixed point in which the accepted acl records and every window limit only grow, so it always converges.
 */
export function computePolicy(f: Folder, all: readonly Held[]): { policy: Policy; ok: (h: Held) => boolean } {
  const who = (id: Uint8Array) => principalOf(f, id);
  const acls = all.filter((h) => h.rec.kind === "acl");
  const cuts = all.filter((h) => h.rec.kind === "cutoff");
  const actorPrincipal = (k: string) => who(Uint8Array.from(Buffer.from(k.slice(0, 64), "hex")));

  // stratum 0: the genesis owner's acl records decide who is (or was) an owner
  const fromGenesis = new Map<string, Held[]>();
  for (const h of acls) if (who(h.rec.replicaId) === f.owner) {
    const subject = hex(h.rec.subject!);
    fromGenesis.set(subject, [...(fromGenesis.get(subject) ?? []), h]);
  }
  const everOwners = new Set([f.owner]);
  const demoted = new Set<string>();
  for (const [subject, hs] of fromGenesis) {
    if (subject === f.owner) continue;
    if (!hs.some((h) => (h.rec.rights ?? 0) & RIGHTS.owner)) continue;
    everOwners.add(subject);
    if (aclHeads(hs).some((h) => !((h.rec.rights ?? 0) & RIGHTS.owner))) demoted.add(subject);
  }
  const owners = new Set([...everOwners].filter((o) => !demoted.has(o)));

  let limits = new Map<string, number>();
  let revoked = new Set<string>();
  let writers = new Set(everOwners);
  const inWindow = (r: SyncRecord, limited: Set<string>) => !limited.has(who(r.replicaId)) || r.counter <= (limits.get(actorKey(r)) ?? 0);
  const okIn = (h: Held): boolean => {
    const r = h.rec;
    const author = who(r.replicaId);
    if (r.kind === "close") return true;
    if (r.kind === "acl") {
      if (!everOwners.has(author)) return false;
      if (author !== f.owner) {
        // other owners manage plain writers only: nothing about owners, no owner bit
        if (everOwners.has(hex(r.subject!)) || (r.rights ?? 0) & RIGHTS.owner) return false;
        if (demoted.has(author) || revoked.has(author)) return inWindow(r, new Set([author]));
      }
      return true;
    }
    return writers.has(author) && inWindow(r, revoked);
  };
  let accepted = 0;
  let rounds = 0;
  let nextReaders = new Set(owners);
  for (rounds = 1; rounds <= 10_000; rounds++) {
    const bySubject = new Map<string, Held[]>();
    const nextWriters = new Set(everOwners);
    let count = 0;
    for (const h of acls) {
      if (!okIn(h)) continue;
      count++;
      const subject = hex(h.rec.subject!);
      if ((h.rec.rights ?? 0) & (RIGHTS.write | RIGHTS.owner)) nextWriters.add(subject); // write rights only grow
      bySubject.set(subject, [...(bySubject.get(subject) ?? []), h]);
    }
    const nextRevoked = new Set<string>();
    nextReaders = new Set(owners);
    for (const [subject, hs] of bySubject) {
      const heads = aclHeads(hs);
      if (heads.every((x) => (x.rec.rights ?? 0) & (RIGHTS.read | RIGHTS.write | RIGHTS.owner))) nextReaders.add(subject);
      if (subject === f.owner) continue;
      if (heads.some((x) => !((x.rec.rights ?? 0) & (RIGHTS.write | RIGHTS.owner)))) nextRevoked.add(subject);
    }
    const limited = new Set([...nextRevoked, ...demoted]);
    const next = new Map(limits); // limits only grow
    const raise = (k: string, n: number) => next.set(k, Math.max(next.get(k) ?? 0, n));
    for (const h of cuts) {
      const r = h.rec;
      if (!okIn(h)) continue;
      if (who(r.replicaId) === who(r.subject!)) continue; // nobody extends their own window
      raise(actorKey({ replicaId: r.subject!, epoch: r.subjectEpoch! }), r.limit ?? 0);
    }
    for (const h of all) {
      if (!okIn(h)) continue;
      for (const v of h.rec.vector ?? []) if (limited.has(who(v.replicaId))) raise(actorKey(v), v.counter);
    }
    for (const k of [...next.keys()]) if (!limited.has(actorPrincipal(k))) next.delete(k);
    const same = count === accepted && eqSet(nextRevoked, revoked) && eqSet(nextWriters, writers) && eqMap(next, limits);
    accepted = count;
    revoked = nextRevoked;
    writers = nextWriters;
    limits = next;
    if (same) break;
  }
  if (rounds > 10_000) throw new Error("computePolicy did not converge"); // cannot happen: everything it accepts only grows
  const policy: Policy = { owners, writers, revoked, demoted, readers: nextReaders, cutoffs: limits, rounds };
  return { policy, ok: okIn };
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
    compareBytes(a.origin.hash, b.origin.hash) ||
    compareBytes(a.held?.hash ?? new Uint8Array(), b.held?.hash ?? new Uint8Array())
  );
}

const writeVRef = (w: Writer, r: VRef) => w.raw(r.replicaId).raw(r.epoch).uint(r.counter).raw(r.hash);
/** The key of one exact record. */
export const exactKey = (r: Ref, hash: Uint8Array): string => `${refKey(r)}:${hex(hash)}`;

/** The longest name a copy gets, in UTF-8 bytes (what most file systems take). */
export const COPY_NAME_BYTES = 255;

/** SPEC 5.4: where the conflict copy of `origin` (a losing version of `path`) lives. */
export function copyPath(folderId: Uint8Array, path: string, origin: VRef, mtime: number, n = 1): string {
  const w = new Writer().raw(enc.encode("hromada-sync/1 copy")).raw(new Uint8Array([0])).raw(folderId).string(path);
  const id = hex(new Uint8Array(createHash("sha256").update(writeVRef(w, origin).done()).digest())).slice(0, 16);
  const slash = path.lastIndexOf("/");
  let dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  let [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const d = new Date(Math.min(Math.max(mtime, 0), 8_640_000_000_000_000));
  const p2 = (n: number) => String(n).padStart(2, "0");
  const t = `${String(d.getUTCFullYear()).padStart(4, "0")}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  const suffix = `.sync-conflict-${t}-${id}${n > 1 ? `-${n}` : ""}`;
  // a file system takes 255 bytes a name: shorten the extension (if it is long), then the stem, a code point at a time
  const bytes = (x: string) => Buffer.byteLength(x, "utf8");
  if (bytes(ext) > 32) ext = "";
  let cps = Array.from(stem);
  while (cps.length && bytes(cps.join("") + suffix + ext) > COPY_NAME_BYTES) cps.pop();
  stem = cps.join("").normalize("NFC");
  while (bytes(stem + suffix + ext) > COPY_NAME_BYTES) { cps = Array.from(stem); cps.pop(); stem = cps.join("").normalize("NFC"); }
  // and a path 4096: a copy that would not fit beside the file goes to the top of the folder
  if (bytes(dir + stem + suffix + ext) > 4096) dir = "";
  return `${dir}${stem}${suffix}${ext}`;
}

/** The heads among the versions of a path (SPEC 5.3): a version an accepted resolve names as a parent is settled - its
 * fate is recorded there - and is never a head; a fork version is never dominated through vectors (they cannot tell
 * the two branches of one actor apart); any other version is a head unless another one dominates it. */
function maximal(versions: Head[], named: Set<string>, byExact: Map<string, Held>, forked: (r: { replicaId: Uint8Array; epoch: Uint8Array }) => boolean): Head[] {
  // a resolve is also superseded by a version that saw all its parents: resolving those parents is deterministic, so
  // whoever saw them saw this outcome, whichever replica recorded it (equal resolutions do not supersede each other)
  const resolution = new Map<Head, { id: string; parents?: Ref[] }>();
  for (const v of versions) {
    const r = v.held!.rec;
    if (r.kind !== "resolve") continue;
    const ps = r.parents!.map((p) => byExact.get(exactKey(p, p.hash)));
    // knowledge of parents is read from vectors: not when a parent, or an entry of their vectors, belongs to a fork
    const readable = ps.every((x) => x && !forked(x.rec) && !(x.rec.vector ?? []).some(forked));
    resolution.set(v, { id: hex(resolutionId(r.parents!)), ...(readable ? { parents: merge(...ps.map((x) => x!.rec.vector ?? [])) } : {}) });
  }
  const live = (v: Head) => !named.has(exactKey(v.held!.rec, v.held!.hash));
  const byVector = versions.filter((v) => live(v) && (v.fork || !versions.some((w) => w !== v && live(w) && compare(v.vector, w.vector) === "before")));
  // what a version knew: a resolve, its parents (its author entry only makes building on it visible); others, their vector
  const knew = (v: Head) => resolution.get(v)?.parents ?? v.vector;
  const out = byVector.filter((v) => {
    const rv = resolution.get(v);
    if (v.fork || !rv?.parents) return true;
    return !byVector.some((w) => w !== v && !w.fork && resolution.get(w)?.id !== rv.id && compare(rv.parents!, knew(w)) === "before" && compare(w.vector, v.vector) !== "before");
  });
  return out.length ? out : byVector; // never an empty path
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
  const winnerKey = contentKey(winner.content);
  for (const h of sorted) {
    if (h.content?.type !== "file") continue;
    // a fork version always gets a copy, even when it wins: a later edit by someone who never saw that branch may
    // replace the path, and the copy keeps it; otherwise the winner needs none, nor a loser equal to it
    if (!h.fork && (h === winner || contentKey(h.content) === winnerKey)) continue;
    const p = copyPath(f.folderId, path, h.origin, h.content.mtime);
    if (seen.has(p)) continue;
    seen.add(p);
    copies.push({ path: p, head: h });
  }
  return { ...(entry ? { entry } : {}), conflict: { path, heads, winner, copies } };
}

/** The whole state of a folder from the records a replica holds. */
export function computeState(f: Folder, held: readonly Held[], evidence?: ReadonlyMap<string, ReadonlySet<string>>): State {
  // distinct signed Merkle leaves per record id: the records held and the stubs of compacted ones (the replica passes
  // them as `evidence`; without it, the records alone)
  let byId: ReadonlyMap<string, ReadonlySet<string>> | undefined = evidence;
  if (!byId) {
    const m = new Map<string, Set<string>>();
    for (const h of held) {
      const k = refKey(h.rec);
      const set = m.get(k) ?? new Set<string>();
      set.add(hex(leafHash(h.bytes)));
      m.set(k, set);
    }
    byId = m;
  }
  // SPEC 5.0: a record counts only once every lower counter of its actor is here (as a record or a stub) - whatever
  // order the network delivered them in, a resolve never counts without the copies written before it
  const present = new Map<string, Set<number>>();
  for (const k of byId.keys()) {
    const i = k.lastIndexOf(":");
    const actor = k.slice(0, i);
    const set = present.get(actor) ?? new Set<number>();
    set.add(Number(k.slice(i + 1)));
    present.set(actor, set);
  }
  const prefix = new Map<string, number>();
  for (const [actor, cs] of present) {
    let n = 0;
    while (cs.has(n + 1)) n++;
    prefix.set(actor, n);
  }
  // ... and only once the epochs its epoch continues (its `close` links) are held up to where it picked up
  const links = new Map<string, { actor: string; limit: number }[]>();
  for (const h of held) {
    if (h.rec.kind !== "close") continue;
    const own = actorKey(h.rec);
    const list = links.get(own) ?? [];
    list.push({ actor: actorKey({ replicaId: h.rec.subject ?? h.rec.replicaId, epoch: h.rec.subjectEpoch! }), limit: h.rec.limit ?? 0 });
    links.set(own, list);
  }
  const chained = new Map<string, boolean>();
  const chainOk = (actor: string): boolean => {
    const known = chained.get(actor);
    if (known !== undefined) return known;
    chained.set(actor, false); // a cycle never completes
    // a link with limit 0 asks for nothing (nothing of the old epoch was built on)
    const ok = (links.get(actor) ?? []).every((l) => l.limit === 0 || ((prefix.get(l.actor) ?? 0) >= l.limit && chainOk(l.actor)));
    chained.set(actor, ok);
    return ok;
  };
  const usable = new Map<string, number>();
  for (const [actor, n] of prefix) usable.set(actor, chainOk(actor) ? n : 0);
  const all = held.filter((h) => h.rec.counter <= (usable.get(actorKey(h.rec)) ?? 0));
  const { policy, ok } = computePolicy(f, all);
  const accepted = new Set(all.filter(ok));
  const forks = new Map<string, number>();
  for (const [k, leaves] of byId) {
    if (leaves.size < 2) continue;
    const i = k.lastIndexOf(":");
    const actor = k.slice(0, i);
    const c = Number(k.slice(i + 1));
    forks.set(actor, Math.min(forks.get(actor) ?? c, c));
  }
  const named = new Set<string>();
  const winners = new Set<string>();
  for (const h of accepted) if (h.rec.kind === "resolve") {
    for (const p of h.rec.parents!) named.add(exactKey(p, p.hash));
    winners.add(exactKey(h.rec.winner!, h.rec.winner!.hash));
  }
  const byPath = new Map<string, Head[]>();
  for (const h of accepted) {
    const r = h.rec;
    if (!isData(r.kind)) continue;
    const origin: VRef = r.kind === "resolve" ? r.winner! : { replicaId: r.replicaId, epoch: r.epoch, counter: r.counter, hash: h.hash };
    // the whole epoch of a forked actor is suspect: where the branches really split cannot be told from what arrived
    // (a branch's first diverging record may never have left it), so every put and delete of it is a fork version
    const fork = forks.has(actorKey(r)); // puts, deletes and resolves alike: a vector cannot tell the branches apart
    const head: Head = { held: h, origin, vector: r.vector!, ...(r.kind === "delete" ? {} : { content: contentOf(r)! }), ...(fork ? { fork: true } : {}) };
    const list = byPath.get(r.path!);
    if (list) list.push(head);
    else byPath.set(r.path!, [head]);
  }
  const heads = new Map<string, Head[]>();
  const byExact = new Map<string, Held>();
  for (const h of accepted) byExact.set(exactKey(h.rec, h.hash), h);
  const forked = (r: { replicaId: Uint8Array; epoch: Uint8Array }) => forks.has(actorKey(r));
  for (const [p, vs] of byPath) heads.set(p, headsOf(vs, named, byExact, forked));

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
  return { policy, accepted, heads, conflicts, view, forks, usable, versions: byPath, named, winners, byExact };
}

/** The heads of one path from all its accepted versions (SPEC 5.3). */
function headsOf(vs: Head[], named: Set<string>, byExact: Map<string, Held>, forked: (r: { replicaId: Uint8Array; epoch: Uint8Array }) => boolean): Head[] {
  // a resolve that only re-asserts a winner some other head already replaced (that head saw the winner's origin) takes
  // no part: its losers have their copies already, and its content was replaced knowingly - re-asserting it brought back
  // content whose bytes were gone (the disk fuzz found it)
  const hs = maximal(vs, named, byExact, forked);
  const keep = hs.filter((h) => {
    if (h.fork || h.held?.rec.kind !== "resolve") return true;
    const o = byExact.get(exactKey(h.origin, h.origin.hash))?.rec.vector;
    if (!o || forked(h.origin) || o.some(forked)) return true; // a fork's vector entries cannot be read
    return !hs.some((w) => w !== h && !w.fork && contentKey(w.content) !== contentKey(h.content) && compare(o, w.vector) === "before");
  });
  return keep.length ? keep : hs;
}

/** 0.6: one more accepted put or delete, applied to a state in place - the same result computeState would give, for the
 * cases where only its own path can change. False (the state untouched) for anything else; the caller then computes
 * the whole state. The caller checks what the state cannot see: the record is the next counter of its actor with nothing
 * held after it (no tail it would unlock), no epoch links to that actor, and only one leaf at its id (no fork). Here:
 * a put or delete, its actor not forked and counting exactly up to it, its author a writer neither revoked nor
 * demoted, no vector entry of a revoked or demoted principal (that would move their window), and its path with no
 * conflict or virtual copy before or after (copies are other paths). */
export function addData(f: Folder, st: State, h: Held): boolean {
  const r = h.rec;
  if (r.kind !== "put" && r.kind !== "delete") return false;
  const a = actorKey(r);
  if (st.forks.has(a) || (st.usable.get(a) ?? 0) !== r.counter - 1) return false;
  const p = st.policy;
  const author = principalOf(f, r.replicaId);
  if (!p.writers.has(author) || p.revoked.has(author) || p.demoted.has(author)) return false;
  for (const v of r.vector ?? []) {
    const w = principalOf(f, v.replicaId);
    if (p.revoked.has(w) || p.demoted.has(w)) return false;
  }
  const path = r.path!;
  if (st.conflicts.has(path) || st.view.get(path)?.virtual) return false;
  const head: Head = { held: h, origin: { replicaId: r.replicaId, epoch: r.epoch, counter: r.counter, hash: h.hash }, vector: r.vector!, ...(r.kind === "delete" ? {} : { content: contentOf(r)! }) };
  const versions = [...(st.versions.get(path) ?? []), head];
  const key = exactKey(r, h.hash);
  // an accepted resolve already names it (as a parent or its winner): that resolve's path - maybe another one, a
  // record out of order or a hostile one - reads it once it is here, so the whole state is computed
  if (st.named.has(key) || st.winners.has(key)) return false;
  st.byExact.set(key, h); // a resolve already accepted may name it as a parent: its path reads it from here
  const hs = headsOf(versions, st.named, st.byExact, (x) => st.forks.has(actorKey(x)));
  const s = settle(f, path, hs);
  if (s.conflict) {
    st.byExact.delete(key);
    return false;
  }
  st.accepted.add(h);
  st.usable.set(a, r.counter);
  st.versions.set(path, versions);
  st.heads.set(path, hs);
  if (s.entry) st.view.set(path, s.entry);
  else st.view.delete(path);
  return true;
}

/** Where two states differ (undefined when they agree): for checking addData against computeState. */
export function stateDiff(a: State, b: State): string | undefined {
  if (viewDigest(a.view) !== viewDigest(b.view)) return "view";
  if (a.accepted.size !== b.accepted.size) return `accepted ${a.accepted.size} vs ${b.accepted.size}`;
  const hashes = new Set([...b.accepted].map((h) => hex(h.hash)));
  for (const h of a.accepted) if (!hashes.has(hex(h.hash))) return "accepted records";
  const headsKey = (m: Map<string, Head[]>) => [...m].map(([p, hs]) => `${p}=${hs.map((h) => exactKey(h.origin, h.origin.hash) + (h.held ? hex(h.held.hash) : "")).sort().join("+")}`).sort().join("|");
  if (headsKey(a.heads) !== headsKey(b.heads)) return "heads";
  if ([...a.conflicts.keys()].sort().join() !== [...b.conflicts.keys()].sort().join()) return "conflicts";
  const m = (x: Map<string, number>) => [...x].filter(([, n]) => n > 0).sort(([p], [q]) => (p < q ? -1 : 1)).join();
  if (m(a.usable) !== m(b.usable)) return "usable";
  if (m(a.forks) !== m(b.forks)) return "forks";
  // what the next in-place update builds on must match too, not only what shows now
  const keys = (x: Map<string, unknown> | Set<string>) => [...x.keys()].sort().join();
  if (keys(a.byExact) !== keys(b.byExact)) return "byExact";
  if (keys(a.named) !== keys(b.named)) return "named";
  if (keys(a.winners) !== keys(b.winners)) return "winners";
  const vs = (x: Map<string, Head[]>) => [...x].map(([p, hs]) => `${p}=${hs.map((h) => exactKey(h.origin, h.origin.hash) + (h.held ? hex(h.held.hash) : "")).sort().join("+")}`).sort().join("|");
  if (vs(a.versions) !== vs(b.versions)) return "versions";
  return undefined;
}

/** A digest of a view: equal for replicas that agree on every path, content and vector. */
export function viewDigest(view: Map<string, Entry>): string {
  const h = createHash("sha256");
  for (const p of [...view.keys()].sort()) {
    const e = view.get(p)!;
    h.update(`${p}\0${contentKey(e)}\0${e.mtime}\0${e.virtual ? 1 : 0}\0${e.vector.map(refKey).join(",")}\0${exactKey(e.origin, e.origin.hash)}\n`);
  }
  return h.digest("hex");
}
