// A replica of a folder in memory: its key and epoch, the records it holds, local edits turned into signed records,
// records received from others (verified, equivocations noticed), the state computed from them (state.ts), conflict
// resolution, epochs, cutoffs and snapshots. No disk and no network here: the file system adapter and the transport
// sit on top (PLAN.md section 2).
import { createHash, randomBytes } from "node:crypto";
import { equalBytes, hex } from "./enc.js";
import { inclusionPath } from "./merkle.js";
import { MAX_BATCH, signBatch, verifyBatch, verifyRecord, type RecordProof, type ReplicaKey, type SignedBatch } from "./batch.js";
import { encodeRecord, sortRefs, type Ref, type SyncRecord } from "./record.js";
import { computeState, principalOf, type Content, type Entry, type Folder, type Held, type State } from "./state.js";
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
  /** The epoch to continue; a new one when absent. */
  epoch?: Uint8Array;
  /** The highest counter that may already have been used in `epoch` (persisted); counting goes on after it. */
  highWater?: number;
  /** Called before a counter beyond the persisted high-water mark is used; persist the value before returning. */
  onHighWater?: (h: { epoch: Uint8Array; highWater: number }) => void;
  /** How far ahead the high-water mark is reserved. */
  headroom?: number;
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
}

export type NewContent = { type: "file"; size: number; mtime: number; sha256: Uint8Array; chunks?: { len: number; sha: Uint8Array }[]; exec?: boolean } | { type: "dir"; mtime: number };

const sha = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());

export class Replica {
  readonly folder: Folder;
  readonly meshId: Uint8Array;
  private key: ReplicaKey;
  private epoch: Uint8Array;
  private counter: number;
  private highWater: number;
  private readonly store = new Map<string, Stored[]>();
  private outbox: Stored[] = [];
  private cache: State | undefined;
  /** The highest counter ever accepted per actor key - never lowered (SPEC 5.2, cutoffs). */
  private readonly acceptedMax = new Map<string, number>();
  private readonly listeners: ((e: ReplicaEvent) => void)[] = [];

  constructor(private readonly o: ReplicaOptions) {
    this.folder = { folderId: o.folderId, owner: o.owner, ...(o.principalOf ? { principalOf: o.principalOf } : {}) };
    this.meshId = o.meshId;
    this.key = o.key;
    this.epoch = o.epoch ?? new Uint8Array(randomBytes(16));
    this.highWater = o.highWater ?? 0;
    this.counter = this.highWater + 1;
  }

  get replicaId(): Uint8Array {
    return this.key.replicaId;
  }
  get actor(): { replicaId: Uint8Array; epoch: Uint8Array } {
    return { replicaId: this.key.replicaId, epoch: this.epoch };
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

  state(): State {
    if (!this.cache) {
      this.cache = computeState(this.folder, [...this.store.values()].flat());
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
    return this.state().policy.writers.has(this.principal);
  }
  isOwner(): boolean {
    return this.state().policy.owners.has(this.principal);
  }
  /** The highest counter held of an actor (its high-water mark as this replica knows it). */
  seen(actor: { replicaId: Uint8Array; epoch: Uint8Array }): number {
    let max = 0;
    const prefix = actorKey(actor);
    for (const [k, list] of this.store) if (k.startsWith(prefix + ":")) for (const s of list) max = Math.max(max, s.rec.counter);
    return max;
  }

  // ---------- local records ----------

  private next(): number {
    const c = this.counter;
    if (c > this.highWater) {
      const hw = c + (this.o.headroom ?? 1000) - 1;
      this.o.onHighWater?.({ epoch: this.epoch, highWater: hw }); // persisted before the counter is used
      this.highWater = hw;
    }
    this.counter = c + 1;
    return c;
  }

  private author(fields: Omit<SyncRecord, "replicaId" | "epoch" | "counter">, withSelf: boolean): SyncRecord {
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

  /** A new version of `path` on this replica. */
  write(path: string, c: NewContent): SyncRecord {
    this.needWrite();
    const content = c.type === "dir" ? { type: "dir" as const, mtime: c.mtime } : { type: "file" as const, size: c.size, mtime: c.mtime, sha256: c.sha256, ...(c.chunks?.length ? { chunks: c.chunks } : {}), ...(c.exec ? { exec: true } : {}) };
    return this.author({ kind: "put", path, ...content, vector: this.pathVector(path) }, true);
  }

  /** Deletes `path` (it must exist in the view). */
  remove(path: string): SyncRecord {
    this.needWrite();
    const e = this.view().get(path);
    if (!e) throw new SyncError("not_found", path);
    return this.author({ kind: "delete", path, type: e.type, vector: this.pathVector(path) }, true);
  }

  /** Owners: give `principal` (hex) rights (bits of RIGHTS), optionally until a time. */
  grant(principal: string, rights: number, until?: number): SyncRecord {
    if (!this.isOwner()) throw new SyncError("not_owner");
    const subject = Uint8Array.from(Buffer.from(principal, "hex"));
    const prev = this.held().filter((s) => s.rec.kind === "acl" && hex(s.rec.subject!) === principal).map((s) => s.rec.vector!);
    return this.author({ kind: "acl", subject, ...(rights ? { rights } : {}), ...(until ? { until } : {}), vector: merge(...prev) }, true);
  }

  /** Owners: take `principal`'s rights away; its records already accepted somewhere stay (SPEC 5.2). */
  revoke(principal: string): SyncRecord[] {
    this.state(); // brings acceptedMax up to date
    const out = [this.grant(principal, 0)];
    const actors = new Map<string, { replicaId: Uint8Array; epoch: Uint8Array }>();
    for (const s of this.held()) if (principalOf(this.folder, s.rec.replicaId) === principal) actors.set(actorKey(s.rec), { replicaId: s.rec.replicaId, epoch: s.rec.epoch });
    for (const [k, a] of actors) out.push(this.author({ kind: "cutoff", subject: a.replicaId, subjectEpoch: a.epoch, ...(this.acceptedMax.get(k) ? { limit: this.acceptedMax.get(k)! } : {}) }, false));
    return out;
  }

  /** Records a resolution for every path in conflict (a resolve plus a put per copy). Returns how many. */
  resolveConflicts(): number {
    if (!this.canWrite()) return 0;
    const conflicts = [...this.state().conflicts.values()];
    for (const c of conflicts) {
      const w = c.winner.content!;
      const parents = sortRefs(c.heads.filter((h) => h.held).map((h) => ({ replicaId: h.held!.rec.replicaId, epoch: h.held!.rec.epoch, counter: h.held!.rec.counter })));
      if (parents.length < 2) continue;
      const copies = c.copies.map((x) => ({ path: x.path, of: x.head.origin })).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
      this.author({ kind: "resolve", path: c.path, ...contentFields(w), vector: merge(...c.heads.map((h) => h.vector)), parents, winner: c.winner.origin, ...(copies.length ? { copies } : {}) }, false);
      for (const x of c.copies) {
        const real = this.state().heads.get(x.path)?.some((h) => !h.virtual);
        if (!real) this.author({ kind: "put", path: x.path, ...contentFields(x.head.content!), vector: this.pathVector(x.path) }, true);
      }
    }
    return conflicts.length;
  }

  /** Ends this epoch (after a restore or a detected rollback) and starts a new one; `knownMax` is the highest counter of
   * this actor any peer reported, so nothing it already has is cut off. */
  rotateEpoch(knownMax = 0): void {
    const last = Math.max(this.counter - 1, knownMax);
    if (this.counter <= last) this.counter = last + 1;
    this.author({ kind: "close", ...(last ? { limit: last } : {}) }, false);
    this.epoch = new Uint8Array(randomBytes(16));
    this.highWater = 0;
    this.counter = 1;
  }

  /** After a proven clone: close the epoch and continue with a new key. */
  rekey(key: ReplicaKey, knownMax = 0): void {
    this.rotateEpoch(knownMax);
    this.retired.set(hex(this.key.replicaId), this.key);
    this.key = key;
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
      group.forEach((s, k) => {
        s.proof = { headerBytes: b.headerBytes, sig: b.sig, leafIndex: k, path: inclusionPath(b.records, k) };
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

  private hold(s: Stored): boolean {
    const k = refKey(s.rec);
    const list = this.store.get(k);
    if (list?.some((x) => equalBytes(x.bytes, s.bytes))) return false;
    if (list) {
      list.push(s);
      this.emit({ type: "equivocation", actor: actorKey(s.rec), counter: s.rec.counter });
    } else this.store.set(k, [s]);
    this.cache = undefined;
    return true;
  }

  /** Takes a signed batch from a peer. Returns how many records were new. */
  receive(b: { headerBytes: Uint8Array; sig: Uint8Array; records: readonly Uint8Array[] }): number {
    const v = verifyBatch(b, this.scope());
    let fresh = 0;
    v.records.forEach((rec, i) => {
      const bytes = b.records[i]!;
      if (this.hold({ rec, bytes, hash: sha(bytes), proof: { headerBytes: b.headerBytes, sig: b.sig, leafIndex: i, path: inclusionPath(b.records, i) } })) fresh++;
    });
    if (fresh) this.followCutoffs();
    return fresh;
  }

  /** Takes single records with their proofs (forwarded, or from a snapshot). */
  receiveRecords(list: readonly { bytes: Uint8Array; proof: RecordProof }[]): number {
    let fresh = 0;
    for (const x of list) {
      const rec = verifyRecord(x.bytes, x.proof, this.scope());
      if (this.hold({ rec, bytes: x.bytes, hash: sha(x.bytes), proof: x.proof })) fresh++;
    }
    if (fresh) this.followCutoffs();
    return fresh;
  }

  /** SPEC 5.2: when an owner cut an actor off, publish the highest counter of it this replica had accepted. */
  private followCutoffs() {
    const st = this.state();
    if (!st.policy.writers.has(this.principal)) return;
    for (const [k, limit] of st.policy.cutoffs) {
      const mine = this.acceptedMax.get(k) ?? 0;
      if (mine <= limit) continue;
      const s = this.held().find((x) => actorKey(x.rec) === k)!;
      if (principalOf(this.folder, s.rec.replicaId) === this.principal) continue;
      this.author({ kind: "cutoff", subject: s.rec.replicaId, subjectEpoch: s.rec.epoch, limit: mine }, false);
      this.emit({ type: "cutoff", actor: k, limit: mine });
    }
  }

  private held(): Stored[] {
    return [...this.store.values()].flat();
  }

  /** Every signed record held, with its proof: what a peer that has nothing needs. */
  records(): { bytes: Uint8Array; proof: RecordProof }[] {
    return this.held().filter((s) => s.proof).map((s) => ({ bytes: s.bytes, proof: s.proof! }));
  }

  /** What a new replica needs for the same state: policy records and the heads of every path (SPEC 6, compaction). */
  snapshot(): Snapshot {
    if (this.outbox.length) throw new SyncError("unflushed", "flush before taking a snapshot");
    const st = this.state();
    const live = new Set<Stored>();
    for (const s of this.held()) if (!isDataKind(s.rec.kind)) live.add(s);
    for (const hs of st.heads.values()) for (const h of hs) if (h.held) live.add(h.held as Stored);
    for (const list of this.store.values()) if (list.length > 1) for (const s of list) live.add(s); // clone evidence
    const coverage: Record<string, number> = {};
    for (const s of this.held()) {
      const k = actorKey(s.rec);
      coverage[k] = Math.max(coverage[k] ?? 0, s.rec.counter);
    }
    return { coverage, records: [...live].map((s) => ({ bytes: s.bytes, proof: s.proof! })) };
  }
}

const isDataKind = (k: SyncRecord["kind"]) => k === "put" || k === "delete" || k === "resolve";

function contentFields(c: Content) {
  return c.type === "dir"
    ? { type: "dir" as const, mtime: c.mtime }
    : { type: "file" as const, size: c.size, mtime: c.mtime, ...(c.sha256 ? { sha256: c.sha256 } : {}), ...(c.chunks.length ? { chunks: c.chunks } : {}), ...(c.exec ? { exec: true } : {}) };
}

