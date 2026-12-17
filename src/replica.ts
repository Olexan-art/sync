// A replica of a folder in memory: its key and epoch, the records it holds, local edits turned into signed records,
// records received from others (verified, equivocations noticed), the state computed from them (state.ts), conflict
// resolution, epochs, cutoffs and snapshots. No disk and no network here: the file system adapter and the transport
// sit on top (PLAN.md section 2).
import { createHash, randomBytes } from "node:crypto";
import { equalBytes, hex, key32 } from "./enc.js";
import { inclusionPath, inclusionPaths, leafHash } from "./merkle.js";
import { MAX_BATCH, signBatch, verifyBatch, verifyRecord, verifyStub, type RecordProof, type ReplicaKey, type SignedBatch, type Stub } from "./batch.js";
import { encodeRecord, sortVRefs, type Ref, type SyncRecord } from "./record.js";
import { compare } from "./vector.js";
import { RIGHTS } from "./record.js";
import { addData, computeState, contentKey, stateDiff, copyPath, principalOf, type Head, type Content, type Entry, type Folder, type Held, type State } from "./state.js";
import { actorKey, bump, merge, refKey } from "./vector.js";

/** A refused operation; `code` says why. */
export class SyncError extends Error {
  constructor(public readonly code: string, message = code) {
    super(message);
    this.name = "SyncError";
  }
}

export interface ReplicaOptions extends Folder {
  meshId: Uint8Array;
  key: ReplicaKey;
  /** Random bytes for new epochs (tests pass a seeded source). */
  random?: (n: number) => Uint8Array;
  /** Leave out: every start of a replica begins a new epoch (PLAN.md 5), so a version written after a restart, a crash
   * or a restore from an old backup never claims records of the old epoch it does not hold. Given only to continue an
   * epoch in the same run - tests, or a simulated live VM clone. */
  epoch?: Uint8Array;
  /** The next counter of `epoch` (with `epoch`). */
  counter?: number;
}

/** A record with what proves it: kept, forwarded, put in snapshots. */
export interface Stored extends Held {
  proof?: RecordProof;
}

export type ReplicaEvent =
  | { type: "equivocation"; actor: string; counter: number }
  | { type: "cutoff"; actor: string; limit: number };

export interface Snapshot {
  /** The highest counter held per actor key. */
  coverage: Record<string, number>;
  records: { bytes: Uint8Array; proof: RecordProof }[];
  /** What is left of compacted records: enough to see a fork later. */
  stubs: Stub[];
}

export type NewContent = { type: "file"; size: number; mtime: number; sha256: Uint8Array; chunks?: { len: number; sha: Uint8Array }[]; exec?: boolean } | { type: "dir"; mtime: number };

/** How far past its contiguous prefix an actor's records are kept while they wait (SPEC 5.0). */
export const MAX_AHEAD = 4096;

const sha = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());

export class Replica {
  readonly folder: Folder;
  readonly meshId: Uint8Array;
  private key: ReplicaKey;
  private epoch: Uint8Array;
  private counter: number;
  private readonly store = new Map<string, Stored[]>();
  /** Stubs of compacted records, by record id and leaf hash. */
  private readonly stubStore = new Map<string, Map<string, Stub>>();
  private outbox: Stored[] = [];
  private cache: State | undefined;
  /** The highest counter ever accepted per actor key - never lowered (SPEC 5.2, cutoffs). */
  private readonly acceptedMax = new Map<string, number>();
  private readonly listeners: ((e: ReplicaEvent) => void)[] = [];
  private readonly random: (n: number) => Uint8Array;

  constructor(o: ReplicaOptions) {
    this.folder = { folderId: o.folderId, owner: o.owner, ...(o.principalOf ? { principalOf: o.principalOf } : {}) };
    this.meshId = o.meshId;
    this.key = o.key;
    this.random = o.random ?? ((n) => new Uint8Array(randomBytes(n)));
    this.epoch = o.epoch ?? this.random(16);
    this.counter = o.epoch ? (o.counter ?? 1) : 1;
  }

  get replicaId(): Uint8Array {
    return this.key.replicaId;
  }
  get actor(): { replicaId: Uint8Array; epoch: Uint8Array } {
    return { replicaId: this.key.replicaId, epoch: this.epoch };
  }
  /** The key, the current epoch and the next counter (to continue the same epoch: a live clone in a simulation). */
  get identity(): { key: ReplicaKey; epoch: Uint8Array; counter: number } {
    return { key: this.key, epoch: this.epoch, counter: this.counter };
  }
  get principal(): string {
    return principalOf(this.folder, this.key.replicaId);
  }
  on(fn: (e: ReplicaEvent) => void): void {
    this.listeners.push(fn);
  }
  private emit(e: ReplicaEvent) {
    for (const fn of this.listeners) fn(e);
  }

  // ---------- state ----------

  /** The accepted records of one path (built once per state, not a walk over every record for each path). */
  acceptedAt(path: string): readonly Held[] {
    const st = this.state();
    // the versions the state keeps per path (puts, deletes, resolves), and the few prunes, which it does not
    if (this.byPath?.st !== st) {
      const map = new Map<string, Held[]>();
      for (const h of st.accepted) if (h.rec.kind === "prune" && h.rec.path !== undefined) map.set(h.rec.path, [...(map.get(h.rec.path) ?? []), h]);
      this.byPath = { st, map };
    }
    const vs = (st.versions.get(path) ?? []).map((h) => h.held!);
    const prunes = this.byPath.map.get(path);
    return prunes ? [...vs, ...prunes] : vs;
  }
  private byPath?: { st: State; map: Map<string, Held[]> };

  state(): State {
    if (!this.cache) {
      Replica.counts.full++;
      this.cache = computeState(this.folder, [...this.store.values()].flat(), this.evidence());
      for (const h of this.cache.accepted) {
        const k = actorKey(h.rec);
        if (h.rec.counter > (this.acceptedMax.get(k) ?? 0)) this.acceptedMax.set(k, h.rec.counter);
      }
    }
    return this.cache;
  }
  view(): Map<string, Entry> {
    return this.state().view;
  }
  canWrite(): boolean {
    const p = this.state().policy;
    return p.writers.has(this.principal) && !p.revoked.has(this.principal);
  }
  isOwner(): boolean {
    return this.state().policy.owners.has(this.principal);
  }
  /** How far an actor's records count here (SPEC 5.0): what a new epoch of this replica can be built on. A link further
   * than this would hide the new epoch from this replica itself until the rest arrived (the fuzz lost versions so). */
  usablePrefix(actor: { replicaId: Uint8Array; epoch: Uint8Array }): number {
    return this.state().usable.get(actorKey(actor)) ?? 0;
  }

  /** A digest of every signed leaf this replica holds of each actor at counters 1..n (records and stubs, both branches
   * of a fork): two replicas whose digests over the same range differ hold different branches there (SPEC 6). */
  digests(ranges: Record<string, number>): Record<string, string> {
    const want = new Map(Object.entries(ranges).filter(([, n]) => Number.isSafeInteger(n) && n > 0));
    const byActor = new Map<string, Map<number, Set<string>>>();
    const add = (k: string, leaf: string) => {
      const i = k.lastIndexOf(":");
      const a = k.slice(0, i);
      const n = Number(k.slice(i + 1));
      if (!(n <= (want.get(a) ?? 0))) return;
      const m = byActor.get(a) ?? new Map<number, Set<string>>();
      const set = m.get(n) ?? new Set<string>();
      set.add(leaf);
      m.set(n, set);
      byActor.set(a, m);
    };
    for (const [k, list] of this.store) for (const s of list) add(k, leafOf(s));
    for (const [k, stubs] of this.stubStore) for (const leaf of stubs.keys()) add(k, leaf);
    const out: Record<string, string> = {};
    for (const [a, upTo] of want) {
      const h = createHash("sha256").update("hromada-sync/1 actor digest\0");
      const m = byActor.get(a);
      for (let n = 1; n <= upTo; n++) h.update(`${n}:${[...(m?.get(n) ?? [])].sort().join(",")};`);
      out[a] = h.digest("hex");
    }
    return out;
  }

  /** May `principal` read the folder at `now`? Owners always; others while every current acl of theirs gives read,
   * write or owner and none has an `until` that has passed (an expired guest is refused before an owner revokes it). */
  mayRead(principal: string, now = Date.now()): boolean {
    const p = this.state().policy;
    if (p.owners.has(principal)) return true;
    if (!p.readers.has(principal)) return false;
    const hs = this.aclsOf(principal);
    const heads = hs.filter((x) => !hs.some((y) => y !== x && compare(x.rec.vector!, y.rec.vector!) === "before"));
    return !heads.some((x) => x.rec.until && x.rec.until <= now);
  }

  /** 0.6.4: may `principal` write to the folder at `now`? Owners (not demoted) always; others while they are writers,
   * not revoked, and none of their current acls has an `until` that has passed. */
  mayWrite(principal: string, now = Date.now()): boolean {
    const p = this.state().policy;
    if (p.owners.has(principal)) return true;
    if (!p.writers.has(principal) || p.revoked.has(principal) || p.demoted.has(principal)) return false;
    const hs = this.aclsOf(principal);
    const heads = hs.filter((x) => !hs.some((y) => y !== x && compare(x.rec.vector!, y.rec.vector!) === "before"));
    return !heads.some((x) => x.rec.until && x.rec.until <= now);
  }

  /** The accepted acls per principal, kept while the policy they make is the state's (rights are asked for on every
   * request of a peer: going over every record each time took longer than answering it). */
  private acls?: { policy: State["policy"]; by: Map<string, Held[]> };
  private aclsBySubject(): Map<string, Held[]> {
    const st = this.state();
    if (this.acls?.policy !== st.policy) {
      const by = new Map<string, Held[]>();
      for (const h of st.accepted) {
        if (h.rec.kind !== "acl") continue;
        const s = hex(h.rec.subject!);
        const list = by.get(s);
        if (list) list.push(h);
        else by.set(s, [h]);
      }
      this.acls = { policy: st.policy, by };
    }
    return this.acls.by;
  }
  private aclsOf(principal: string): Held[] {
    return this.aclsBySubject().get(principal) ?? [];
  }

  /** How far this replica holds every actor it knows without a gap: what to ask a peer for after (the cursor). */
  coverage(): Record<string, number> {
    const counters = new Map<string, Set<number>>();
    const add = (k: string) => {
      const i = k.lastIndexOf(":");
      const a = k.slice(0, i);
      const set = counters.get(a) ?? new Set<number>();
      set.add(Number(k.slice(i + 1)));
      counters.set(a, set);
    };
    for (const k of this.store.keys()) add(k);
    for (const k of this.stubStore.keys()) add(k);
    const out: Record<string, number> = {};
    for (const [a, cs] of counters) {
      let n = 0;
      while (cs.has(n + 1)) n++;
      out[a] = n;
    }
    return out;
  }

  /** How far this replica holds an actor without a gap (records and stubs). */
  heldPrefix(actor: { replicaId: Uint8Array; epoch: Uint8Array }): number {
    return this.prefixes.get(actorKey(actor))?.n ?? 0;
  }
  /** Per actor: the counters held (records and stubs) and how far they run without a gap - kept as they arrive
   * (nothing held is ever dropped), not found by walking every record for each record received. */
  private readonly prefixes = new Map<string, { cs: Set<number>; n: number }>();
  private heldCounter(actor: string, counter: number) {
    let p = this.prefixes.get(actor);
    if (!p) {
      p = { cs: new Set(), n: 0 };
      this.prefixes.set(actor, p);
    }
    if (counter <= p.n) return; // a second branch or a stub of a counter already counted: nothing to keep
    p.cs.add(counter);
    while (p.cs.has(p.n + 1)) p.cs.delete(++p.n);
  }

  /** The highest counter held of an actor (its high-water mark as this replica knows it). Kept as records are held
   * (records are never dropped from the store), not found by walking every record on each write. */
  seen(actor: { replicaId: Uint8Array; epoch: Uint8Array }): number {
    return this.seenMax.get(actorKey(actor)) ?? 0;
  }
  private readonly seenMax = new Map<string, number>();

  /** Runs `fn` (synchronous) with the state as it stood when it began: the records this replica authors inside do not
   * make the next read compute the whole state again. For a pass that records many local changes at once (a first scan
   * of a large folder): every read inside is about the rights of this replica and the heads of the path being written,
   * which this replica's own new versions of *other* paths do not change. Anything received inside still invalidates. */
  batch<T>(fn: () => T): T {
    this.state();
    this.frozen++;
    try {
      return fn();
    } finally {
      this.frozen--;
      if (!this.frozen) this.settleBatch();
    }
  }
  private frozen = 0;
  /** This replica's own records of the batch, in the order written, not yet in the state. */
  private batchHeld: Stored[] = [];

  /** 0.6: the batch's own puts and deletes go into the state in place, one after another (each the next counter of
   * this actor - the "tail" of one is the next one of the batch); anything else, or any that touches more than its own
   * path, computes the state whole, as before. */
  private settleBatch() {
    const list = this.batchHeld;
    this.batchHeld = [];
    if (!this.cache || !list.length) return;
    const a = actorKey(this.actor);
    const fast = !this.linkTargets.has(a) && list.every((s) => (s.rec.kind === "put" || s.rec.kind === "delete") && this.leavesOf(refKey(s.rec)).size === 1);
    if (fast) {
      for (const s of list) {
        if (!addData(this.folder, this.cache, s)) {
          this.cache = undefined;
          return;
        }
        const k = actorKey(s.rec);
        if (s.rec.counter > (this.acceptedMax.get(k) ?? 0)) this.acceptedMax.set(k, s.rec.counter);
        Replica.counts.fast++;
      }
      this.byPath = undefined;
      if (process.env.SYNC_CHECK_STATE === "1") {
        const diff = stateDiff(this.cache, computeState(this.folder, [...this.store.values()].flat(), this.evidence()));
        if (diff) throw new Error(`incremental state differs from computeState after a batch of ${list.length}: ${diff}`);
      }
      return;
    }
    this.cache = undefined;
  }

  // ---------- local records ----------

  private next(): number {
    const c = this.counter;
    this.counter = c + 1;
    return c;
  }

  private author(fields: Omit<SyncRecord, "replicaId" | "epoch" | "counter">, withSelf: boolean): SyncRecord {
    if (!this.linking) {
      // a record of this very actor at or past our counter that we did not write: a live clone or a restored copy runs
      // the same epoch elsewhere - go on in a new epoch before writing anything
      if (this.seen(this.actor) >= this.counter) this.rotateEpoch();
      // the first record of an epoch: link the earlier epochs of this replica first (SPEC 5.0), so nobody takes this
      // epoch without the history it was written on
      if (this.counter === 1) this.linkEarlier();
    }
    const counter = this.next();
    const r = { ...fields, replicaId: this.key.replicaId, epoch: this.epoch, counter } as SyncRecord;
    if (withSelf) r.vector = bump(r.vector ?? [], this.actor, counter);
    const bytes = encodeRecord(r);
    const s: Stored = { rec: r, bytes, hash: sha(bytes) };
    this.outbox.push(s);
    this.hold(s);
    return r;
  }

  private needWrite() {
    if (!this.canWrite()) throw new SyncError("not_allowed", "this replica may not write to the folder");
  }

  private pathVector(path: string): Ref[] {
    return merge(...(this.state().heads.get(path) ?? []).map((h) => h.vector));
  }

  /** A new version of `path` on this replica. A path in conflict is resolved first, so no losing version is lost. */
  write(path: string, c: NewContent, o: { basis?: Ref[] } = {}): SyncRecord {
    this.needWrite();
    this.resolveConflicts(new Set([path]));
    const content = c.type === "dir" ? { type: "dir" as const, mtime: c.mtime } : { type: "file" as const, size: c.size, mtime: c.mtime, sha256: c.sha256, ...(c.chunks?.length ? { chunks: c.chunks } : {}), ...(c.exec ? { exec: true } : {}) };
    // basis: the version this content was made from (on a disk: the one the file held). Without it the new version
    // builds on every head of the path - right for an edit made while looking at the current view, wrong for a file
    // edited on disk while another version arrived: that one must stay concurrent, not be silently superseded.
    return this.author({ kind: "put", path, ...content, vector: o.basis ?? this.pathVector(path) }, true);
  }

  /** Deletes `path` (it must exist in the view). */
  remove(path: string, o: { basis?: Ref[]; type?: "file" | "dir" } = {}): SyncRecord {
    this.needWrite();
    this.resolveConflicts(new Set([path]));
    const e = this.view().get(path);
    if (!e && !o.type) throw new SyncError("not_found", path);
    return this.author({ kind: "delete", path, type: o.type ?? e!.type, vector: o.basis ?? this.pathVector(path) }, true);
  }

  /** Owners: give `principal` (hex) rights (bits of RIGHTS), optionally until a time. */
  /** Owners: give `principal` (hex) rights (bits of RIGHTS), optionally until a time. Owner status is the genesis
   * owner's alone to give and take (SPEC 5.2); taking it away also publishes cutoffs, as a revocation does. */
  grant(principal: string, rights: number, until?: number): SyncRecord[] {
    const p = this.state().policy;
    if (!p.owners.has(this.principal)) throw new SyncError("not_owner");
    const aboutOwner = p.owners.has(principal) || p.demoted.has(principal) || (rights & RIGHTS.owner) !== 0;
    if (aboutOwner && this.principal !== this.folder.owner) throw new SyncError("genesis_only", "only the folder's first owner manages owners");
    const subject = Uint8Array.from(Buffer.from(principal, "hex"));
    const prev = this.held().filter((s) => s.rec.kind === "acl" && hex(s.rec.subject!) === principal).map((s) => s.rec.vector!);
    const out = [this.author({ kind: "acl", subject, ...(rights ? { rights } : {}), ...(until ? { until } : {}), vector: merge(...prev) }, true)];
    const demoting = p.owners.has(principal) && !(rights & RIGHTS.owner);
    if (demoting || !(rights & (RIGHTS.write | RIGHTS.owner))) out.push(...this.cutOff(principal));
    return out;
  }

  /** Owners: take `principal`'s rights away; its records already accepted somewhere stay (SPEC 5.2). */
  revoke(principal: string): SyncRecord[] {
    return this.grant(principal, 0);
  }

  /** Cutoffs at the highest counter of each actor of `principal` this replica accepted. */
  private cutOff(principal: string): SyncRecord[] {
    this.state(); // brings acceptedMax up to date
    const out: SyncRecord[] = [];
    const actors = new Map<string, { replicaId: Uint8Array; epoch: Uint8Array }>();
    for (const s of this.held()) if (principalOf(this.folder, s.rec.replicaId) === principal) actors.set(actorKey(s.rec), { replicaId: s.rec.replicaId, epoch: s.rec.epoch });
    for (const [k, a] of actors) out.push(this.author({ kind: "cutoff", subject: a.replicaId, subjectEpoch: a.epoch, ...(this.acceptedMax.get(k) ? { limit: this.acceptedMax.get(k)! } : {}) }, false));
    return out;
  }

  /** Owners: `until` for writing (SPEC 5.2). The state never reads a clock; an owner replica calls this with its own
   * time, and every grant whose `until` has passed is revoked by an ordinary, signed revocation. Returns the principals. */
  expireGrants(now = Date.now()): string[] {
    const st = this.state();
    if (!st.policy.owners.has(this.principal)) return [];
    const out: string[] = [];
    for (const [subject, hs] of [...this.aclsBySubject()]) {
      if (st.policy.revoked.has(subject) || subject === this.folder.owner) continue;
      const heads = hs.filter((x) => !hs.some((y) => y !== x && compare(x.rec.vector!, y.rec.vector!) === "before"));
      if (!heads.some((x) => x.rec.until && x.rec.until <= now)) continue;
      if (subject !== this.principal && (this.principal === this.folder.owner || !(st.policy.owners.has(subject) || st.policy.demoted.has(subject)))) {
        this.revoke(subject);
        out.push(subject);
      }
    }
    return out;
  }

  /** Records a resolution for every path in conflict (a resolve plus a put per copy). Returns how many. */
  resolveConflicts(only?: Set<string>): number {
    if (!this.canWrite()) return 0;
    const conflicts = [...this.state().conflicts.values()].filter((c) => !only || only.has(c.path));
    for (const c of conflicts) {
      const w = c.winner.content!;
      const parents = sortVRefs(c.heads.filter((h) => h.held).map((h) => ({ replicaId: h.held!.rec.replicaId, epoch: h.held!.rec.epoch, counter: h.held!.rec.counter, hash: h.held!.hash })));
      if (parents.length < 2) continue;
      const copies = () => c.copies.map((x) => ({ path: x.path, of: x.head.origin })).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
      // the copies first: a cutoff or a close keeps a prefix of an author's records, so a resolve that counts always
      // comes with the copies it relies on (the fuzz lost a version when a revocation fell between them)
      for (const x of c.copies) {
        // always our own copy. Where the copy's name already holds something else (another file, an edited copy), the
        // copy goes to the next free name (-2, -3...) instead: it never replaces what stands there. Skipping it, as
        // 0.2.0 did, lost the version; a rare extra copy is the price.
        x.path = this.freeCopyPath(x.path, c.path, x.head);
        this.author({ kind: "put", path: x.path, ...contentFields(x.head.content!), vector: this.pathVector(x.path) }, true);
      }
      this.author({ kind: "resolve", path: c.path, ...contentFields(w), vector: merge(...c.heads.map((h) => h.vector)), parents, winner: c.winner.origin, ...(c.copies.length ? { copies: copies() } : {}) }, true);
    }
    return conflicts.length;
  }

  private linking = false;

  /** Writes a link (`close`) to every earlier epoch of this replica that no link names yet. */
  private linkEarlier(): void {
    const mine = hex(this.key.replicaId);
    const epochs = new Map<string, Uint8Array>();
    const linked = new Set<string>();
    for (const s of this.held()) {
      const r = s.rec;
      if (r.kind === "close") linked.add(actorKey({ replicaId: r.subject ?? r.replicaId, epoch: r.subjectEpoch! }));
      if (hex(r.replicaId) === mine && !equalBytes(r.epoch, this.epoch)) epochs.set(actorKey(r), r.epoch);
    }
    this.linking = true;
    try {
      for (const [k, epoch] of epochs) {
        if (linked.has(k)) continue;
        const limit = this.usablePrefix({ replicaId: this.key.replicaId, epoch });
        if (!limit) continue; // nothing of it counts here, so nothing written now depends on it
        this.author({ kind: "close", subjectEpoch: epoch, ...(limit ? { limit } : {}) }, false);
      }
    } finally {
      this.linking = false;
    }
  }

  /** The copy's name, or the next one (-2, -3...) when that name holds other content (SPEC 5.4). */
  private freeCopyPath(path: string, original: string, head: Head): string {
    const want = contentKey(head.content);
    const taken = (p: string) => (this.state().heads.get(p) ?? []).some((h) => !h.virtual && contentKey(h.content) !== want);
    if (!taken(path)) return path;
    for (let n = 2; n < 1000; n++) {
      const p = copyPath(this.folder.folderId, original, head.origin, head.content!.mtime, n);
      if (!taken(p)) return p;
    }
    return path;
  }

  /** Goes on in a new epoch (a live clone or a restore was noticed). The new epoch's first record links the old one as far
   * as this replica holds it without a gap - never further: a link past what it holds would hide its own new epoch from
   * itself until the gap filled (the fuzz lost a version that way). */
  rotateEpoch(): void {
    const old = this.actor;
    const last = this.usablePrefix(old);
    this.epoch = this.random(16);
    this.counter = 1;
    if (!last) return; // nothing of the old epoch counts here: nothing to link
    this.linking = true;
    try {
      this.author({ kind: "close", subjectEpoch: old.epoch, limit: last }, false);
    } finally {
      this.linking = false;
    }
  }

  /** After a proven clone: go on with a new key; its first record links the old actor (as far as it is held). */
  rekey(key: ReplicaKey): void {
    const old = this.actor;
    const last = this.usablePrefix(old);
    this.retired.set(hex(this.key.replicaId), this.key);
    this.key = key;
    this.epoch = this.random(16);
    this.counter = 1;
    if (!last) return;
    this.linking = true;
    try {
      this.author({ kind: "close", subject: old.replicaId, subjectEpoch: old.epoch, limit: last }, false);
    } finally {
      this.linking = false;
    }
  }

  /** Signs what was written since the last flush: batches of contiguous counters of one actor. */
  flush(): SignedBatch[] {
    const out: SignedBatch[] = [];
    let i = 0;
    while (i < this.outbox.length) {
      const first = this.outbox[i]!.rec;
      let j = i + 1;
      while (j < this.outbox.length && j - i < MAX_BATCH) {
        const r = this.outbox[j]!.rec;
        if (!equalBytes(r.replicaId, first.replicaId) || !equalBytes(r.epoch, first.epoch) || r.counter !== first.counter + (j - i)) break;
        j++;
      }
      const group = this.outbox.slice(i, j);
      const key = equalBytes(first.replicaId, this.key.replicaId) ? this.key : this.retired.get(hex(first.replicaId));
      if (!key) throw new SyncError("no_key", "the key of an earlier identity is gone");
      const b = signBatch(key, { meshId: this.meshId, folderId: this.folder.folderId }, group.map((s) => s.rec));
      const paths = inclusionPaths(b.records);
      group.forEach((s, k) => {
        s.proof = { headerBytes: b.headerBytes, sig: b.sig, leafIndex: k, path: paths[k]! };
      });
      out.push(b);
      i = j;
    }
    this.outbox = [];
    return out;
  }
  private readonly retired = new Map<string, ReplicaKey>();

  // ---------- receiving ----------

  private scope() {
    return { meshId: this.meshId, folderId: this.folder.folderId };
  }

  /** Distinct signed leaves per record id, from records and stubs (SPEC 5.3, forks). */
  private evidence(): Map<string, Set<string>> {
    const m = new Map<string, Set<string>>();
    const add = (k: string, leaf: string) => {
      const set = m.get(k) ?? new Set<string>();
      set.add(leaf);
      m.set(k, set);
    };
    for (const [k, list] of this.store) for (const s of list) add(k, leafOf(s));
    for (const [k, stubs] of this.stubStore) for (const leaf of stubs.keys()) add(k, leaf);
    return m;
  }

  private leavesOf(k: string): Set<string> {
    const out = new Set<string>();
    for (const s of this.store.get(k) ?? []) out.add(leafOf(s));
    for (const leaf of this.stubStore.get(k)?.keys() ?? []) out.add(leaf);
    return out;
  }

  private hold(s: Stored): boolean {
    const k = refKey(s.rec);
    const list = this.store.get(k);
    if (list?.some((x) => equalBytes(x.bytes, s.bytes))) return false;
    const leaves = this.leavesOf(k);
    const leaf = leafOf(s);
    if (leaves.size && !leaves.has(leaf)) this.emit({ type: "equivocation", actor: actorKey(s.rec), counter: s.rec.counter });
    if (list) list.push(s);
    else this.store.set(k, [s]);
    this.known.add(key32(s.hash));
    const a = actorKey(s.rec);
    if (s.rec.counter > (this.seenMax.get(a) ?? 0)) this.seenMax.set(a, s.rec.counter);
    this.heldCounter(a, s.rec.counter);
    if (s.rec.kind === "close") this.linkTargets.add(actorKey({ replicaId: s.rec.subject ?? s.rec.replicaId, epoch: s.rec.subjectEpoch! }));
    const own = equalBytes(s.rec.replicaId, this.key.replicaId);
    // inside a batch only this replica's own records arrive here (author); the state is recomputed when it ends
    if (this.frozen && own && (s.rec.kind === "put" || s.rec.kind === "delete" || s.rec.kind === "close")) {
      this.batchHeld.push(s);
      return true;
    }
    // 0.6: the next put or delete of an actor, touching only its own path, updates the state in place
    if (this.cache && this.nextOnly(s) && addData(this.folder, this.cache, s)) {
      this.byPath = undefined;
      if (s.rec.counter > (this.acceptedMax.get(a) ?? 0)) this.acceptedMax.set(a, s.rec.counter);
      Replica.counts.fast++;
      if (process.env.SYNC_CHECK_STATE === "1") {
        const full = computeState(this.folder, [...this.store.values()].flat(), this.evidence());
        const diff = stateDiff(this.cache, full);
        if (diff) throw new Error(`incremental state differs from computeState: ${diff} (${s.rec.kind} ${s.rec.path} ${a}:${s.rec.counter})`);
      }
      return true;
    }
    this.cache = undefined;
    this.batchHeld = []; // the next state is computed with them
    return true;
  }

  /** Actors an epoch link (close) names: a record of theirs can make another actor's records count. */
  private readonly linkTargets = new Set<string>();
  /** How often the state was updated in place (0.6), and computed whole - for tests and benchmarks. */
  static readonly counts = { fast: 0, full: 0 };
  /** What addData cannot see from the state: the record is the next counter of its actor with nothing held after it,
   * no epoch link names its actor, and it is the only leaf at its id. */
  private nextOnly(s: Stored): boolean {
    const a = actorKey(s.rec);
    const p = this.prefixes.get(a);
    if (!p || p.n !== s.rec.counter || p.cs.size) return false;
    if (this.linkTargets.has(a)) return false;
    return this.leavesOf(refKey(s.rec)).size === 1;
  }

  private readonly known = new Set<string>();
  /** Whether these exact record bytes are held (by their SHA-256: 64 hex characters per record, not the record). */
  private holds(bytes: Uint8Array): boolean {
    return this.known.has(key32(sha(bytes)));
  }

  /** A record more than MAX_AHEAD counters past what is held of its actor without a gap is not kept: records that cannot
   * count yet are bounded, so a peer cannot fill memory with them. */
  private tooFarAhead(rec: SyncRecord): boolean {
    return rec.counter > this.heldPrefix(rec) + MAX_AHEAD;
  }

  /** Takes stubs of records a peer compacted away. Returns how many were new. */
  receiveStubs(list: readonly Stub[]): number {
    let fresh = 0;
    for (const s of list) {
      const id = verifyStub(s, this.scope());
      const k = refKey(id);
      const leaf = hex(s.leaf);
      const leaves = this.leavesOf(k);
      if (leaves.has(leaf)) continue;
      if (leaves.size) this.emit({ type: "equivocation", actor: actorKey(id), counter: id.counter });
      const m = this.stubStore.get(k) ?? new Map<string, Stub>();
      m.set(leaf, s);
      this.stubStore.set(k, m);
      this.heldCounter(actorKey(id), id.counter);
      this.cache = undefined;
      this.batchHeld = [];
      fresh++;
    }
    return fresh;
  }

  /** The stubs held (of records compacted here or elsewhere). */
  stubs(): Stub[] {
    return [...this.stubStore.values()].flatMap((m) => [...m.values()]);
  }

  /** Takes a signed batch from a peer. Returns how many records were new. */
  receive(b: { headerBytes: Uint8Array; sig: Uint8Array; records: readonly Uint8Array[] }): number {
    const v = verifyBatch(b, this.scope());
    let fresh = 0;
    v.records.forEach((rec, i) => {
      const bytes = b.records[i]!;
      if (this.tooFarAhead(rec)) return;
      if (this.hold({ rec, bytes, hash: sha(bytes), proof: { headerBytes: b.headerBytes, sig: b.sig, leafIndex: i, path: inclusionPath(b.records, i) } })) fresh++;
    });
    if (fresh) this.followCutoffs();
    return fresh;
  }

  /** Takes single records with their proofs (forwarded, or from a snapshot). */
  receiveRecords(list: readonly { bytes: Uint8Array; proof: RecordProof }[]): number {
    let fresh = 0;
    for (const x of list) {
      if (this.holds(x.bytes)) continue; // already here: nothing to check
      const rec = verifyRecord(x.bytes, x.proof, this.scope());
      if (this.tooFarAhead(rec)) continue; // waits at the sender; asked for again once the gap is filled
      if (this.hold({ rec, bytes: x.bytes, hash: sha(x.bytes), proof: x.proof })) fresh++;
    }
    if (fresh) this.followCutoffs();
    return fresh;
  }

  /** SPEC 5.2: when an owner cut an actor off, publish the highest counter of it this replica had accepted. */
  private followCutoffs() {
    const st = this.state();
    const limited = new Set([...st.policy.revoked, ...st.policy.demoted]);
    if (!this.canWrite() || !limited.size) return;
    const actors = new Map<string, SyncRecord>();
    for (const s of this.held()) if (limited.has(principalOf(this.folder, s.rec.replicaId))) actors.set(actorKey(s.rec), s.rec);
    for (const [k, r] of actors) {
      const mine = this.acceptedMax.get(k) ?? 0;
      if (mine <= (st.policy.cutoffs.get(k) ?? 0)) continue;
      if (principalOf(this.folder, r.replicaId) === this.principal) continue;
      this.author({ kind: "cutoff", subject: r.replicaId, subjectEpoch: r.epoch, limit: mine }, false);
      this.emit({ type: "cutoff", actor: k, limit: mine });
    }
  }

  private held(): Stored[] {
    return [...this.store.values()].flat();
  }

  /** Every signed record held, with its proof: what a peer that has nothing needs. */
  records(): { bytes: Uint8Array; proof: RecordProof; hash: Uint8Array }[] {
    return this.held().filter((s) => s.proof).map((s) => ({ bytes: s.bytes, proof: s.proof!, hash: s.hash }));
  }

  /** What a new replica needs for the same state: policy records and the heads of every path (SPEC 6, compaction). */
  snapshot(): Snapshot {
    if (this.outbox.length) throw new SyncError("unflushed", "flush before taking a snapshot");
    const st = this.state();
    const live = new Set<Stored>();
    // only a record that counts and was superseded loses its body; one still waiting (for a lower counter, an epoch it
    // continues, or a grant) is kept whole - dropping it lost a copy in the fuzz
    for (const s of this.held()) if (!isDataKind(s.rec.kind) || !st.accepted.has(s)) live.add(s);
    for (const hs of st.heads.values()) for (const h of hs) if (h.held) live.add(h.held as Stored);
    for (const list of this.store.values()) if (list.length > 1) for (const s of list) live.add(s); // clone evidence
    const coverage: Record<string, number> = {};
    for (const s of this.held()) {
      const k = actorKey(s.rec);
      coverage[k] = Math.max(coverage[k] ?? 0, s.rec.counter);
    }
    // the dropped records leave stubs, so a fork they took part in stays visible
    const stubs = this.stubs();
    for (const s of this.held()) if (!live.has(s) && s.proof) stubs.push({ leaf: leafHash(s.bytes), proof: s.proof });
    return { coverage, records: [...live].map((s) => ({ bytes: s.bytes, proof: s.proof! })), stubs };
  }
}

/** The hex Merkle leaf hash of a stored record, computed once. */
const leaves = new WeakMap<Stored, string>();
function leafOf(s: Stored): string {
  let l = leaves.get(s);
  if (!l) {
    l = hex(leafHash(s.bytes));
    leaves.set(s, l);
  }
  return l;
}

const isDataKind = (k: SyncRecord["kind"]) => k === "put" || k === "delete" || k === "resolve";

function contentFields(c: Content) {
  return c.type === "dir"
    ? { type: "dir" as const, mtime: c.mtime }
    : { type: "file" as const, size: c.size, mtime: c.mtime, ...(c.sha256 ? { sha256: c.sha256 } : {}), ...(c.chunks.length ? { chunks: c.chunks } : {}), ...(c.exec ? { exec: true } : {}) };
}

