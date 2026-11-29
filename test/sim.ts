// A simulated world for stage 0.2: devices (a main identity each) with replicas of one folder, a network that delivers
// any subset of records in any order, restarts from snapshots, restores from old backups, VM clones and revocations.
// Seeded, so a failing run is reproduced by its seed. No disk, no hromada.
import { hex } from "../src/enc.js";
import { replicaKey } from "../src/batch.js";
import { RIGHTS } from "../src/record.js";
import { Replica, SyncError, type NewContent, type ReplicaEvent } from "../src/replica.js";
import { contentKey, viewDigest, type Folder } from "../src/state.js";
import { checkInvariants } from "../src/invariants.js";
import { actorKey } from "../src/vector.js";
import { createHash } from "node:crypto";

export class Rng {
  constructor(private s: number) {
    if (!this.s) this.s = 1;
  }
  next(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x >>> 0;
    return this.s / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(xs: readonly T[]): T {
    return xs[this.int(xs.length)]!;
  }
  bytes(n: number): Uint8Array {
    return Uint8Array.from({ length: n }, () => this.int(256));
  }
}

interface Device {
  name: string;
  principal: string;
  replica: Replica;
  backup?: { records: ReturnType<Replica["records"]>; stubs: ReturnType<Replica["stubs"]>; identity: Replica["identity"] };
  /** Equivocation of its actor seen somewhere: it re-keys at its next step. */
  mustRekey?: boolean;
  revoked?: boolean;
}

const PATHS = ["a.txt", "b.txt", "notes.md", "dir/c.txt", "dir/d.md", "dir", "x"];
const meshId = new TextEncoder().encode("sim-mesh");
const sha = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());

export class World {
  readonly rng: Rng;
  readonly devices: Device[] = [];
  readonly bindings = new Map<string, string>();
  readonly folder: Folder;
  /** Contents a user replaced or deleted knowingly: they may disappear. */
  readonly superseded = new Set<string>();
  readonly log: string[] = [];
  private seq = 0;

  constructor(seed: number, n: number) {
    this.rng = new Rng(seed);
    const principals = Array.from({ length: n }, () => hex(this.rng.bytes(32)));
    this.folder = { folderId: this.rng.bytes(16), owner: principals[0]!, principalOf: (id) => this.bindings.get(hex(id)) ?? hex(id) };
    principals.forEach((p, i) => {
      this.devices.push({ name: `d${i}`, principal: p, replica: this.newReplica(p) });
    });
    const owner = this.devices[0]!.replica;
    for (const d of this.devices.slice(1)) owner.grant(d.principal, RIGHTS.read | RIGHTS.write);
    for (const d of this.devices.slice(1)) this.deliver(this.devices[0]!, d, 1);
  }

  /** A replica of a device: a fresh key, or the device's key again after a restart (a new epoch), or - for a live clone
   * only - the very same epoch and counter. */
  private newReplica(principal: string, o: { key?: Replica["identity"]["key"]; live?: Replica["identity"] } = {}): Replica {
    const key = o.live?.key ?? o.key ?? replicaKey(this.rng.bytes(32));
    this.bindings.set(hex(key.replicaId), principal);
    const r = new Replica({ meshId, ...this.folder, key, random: (n) => this.rng.bytes(n), epoch: o.live?.epoch ?? this.rng.bytes(16), ...(o.live ? { counter: o.live.counter } : {}) });
    r.on((e) => this.onEvent(e));
    return r;
  }

  private onEvent(e: ReplicaEvent) {
    if (e.type !== "equivocation") return;
    for (const d of this.devices) if (actorKey(d.replica.actor) === e.actor) d.mustRekey = true;
  }

  /** `from`'s records reach `to`, each with probability `p`, in a shuffled order. */
  deliver(from: Device, to: Device, p: number): number {
    from.replica.flush();
    const stubs = from.replica.stubs().filter(() => this.rng.next() < p);
    const recs = from.replica.records().filter(() => this.rng.next() < p);
    for (let i = recs.length - 1; i > 0; i--) {
      const j = this.rng.int(i + 1);
      [recs[i], recs[j]] = [recs[j]!, recs[i]!];
    }
    return to.replica.receiveRecords(recs) + to.replica.receiveStubs(stubs);
  }

  private rekeyIfNeeded(d: Device) {
    if (!d.mustRekey) return;
    d.mustRekey = false;
    const key = replicaKey(this.rng.bytes(32));
    this.bindings.set(hex(key.replicaId), d.principal);
    d.replica.rekey(key);
    this.log.push(`${d.name} rekey`);
  }

  private content(): NewContent {
    const id = `content ${this.seq++} ${this.rng.next()}`;
    const mtime = (1 + this.rng.int(4)) * 1000; // few values: ties happen
    return { type: "file", size: id.length, mtime, sha256: sha(id), chunks: [{ len: id.length, sha: sha(`chunk ${id}`) }] };
  }

  /** One random step. */
  step(): void {
    const d = this.rng.pick(this.devices);
    this.rekeyIfNeeded(d);
    const r = d.replica;
    const roll = this.rng.next();
    try {
      if (roll < 0.3) {
        const path = this.rng.pick(PATHS);
        const c: NewContent = path === "dir" && this.rng.next() < 0.5 ? { type: "dir", mtime: 1000 } : this.content();
        const before = r.view().get(path);
        r.write(path, c);
        if (before) this.superseded.add(contentKey(before));
        this.log.push(`${d.name} write ${path}`);
      } else if (roll < 0.4) {
        const paths = [...r.view().keys()];
        if (!paths.length) return;
        const path = this.rng.pick(paths);
        const before = r.view().get(path)!;
        r.remove(path);
        this.superseded.add(contentKey(before));
        this.log.push(`${d.name} remove ${path}`);
      } else if (roll < 0.75) {
        const to = this.rng.pick(this.devices.filter((x) => x !== d));
        const n = this.deliver(d, to, this.rng.next() < 0.5 ? 1 : 0.6);
        this.log.push(`${d.name} -> ${to.name} (${n})`);
      } else if (roll < 0.83) {
        r.resolveConflicts();
        this.log.push(`${d.name} resolve`);
      } else if (roll < 0.88) {
        // a restart: everything but the snapshot is compacted away
        r.flush();
        const snap = r.snapshot();
        d.replica = this.newReplica(d.principal, { key: r.identity.key });
        d.replica.receiveRecords(snap.records);
        d.replica.receiveStubs(snap.stubs);
        this.log.push(`${d.name} restart from snapshot`);
      } else if (roll < 0.92) {
        r.flush();
        d.backup = { records: r.records(), stubs: r.stubs(), identity: r.identity };
        this.log.push(`${d.name} backup`);
      } else if (roll < 0.95 && d.backup) {
        // restored from the old backup; says hello to whoever it can reach, closes the epoch if they saw more
        d.replica = this.newReplica(d.principal, { key: d.backup.identity.key });
        d.replica.receiveRecords(d.backup.records);
        d.replica.receiveStubs(d.backup.stubs);
        const reach = this.devices.filter((x) => x !== d && this.rng.next() < 0.7);
        const known = Math.max(0, ...reach.map((x) => x.replica.seen(d.replica.actor)));
        if (known > d.replica.seen(d.replica.actor)) d.replica.rotateEpoch();
        this.log.push(`${d.name} restore from backup (peers saw ${known})`);
      } else if (roll < 0.97 && this.devices.length < 6) {
        // a VM clone: the same device identity, key, epoch and records
        r.flush();
        const twin: Device = { name: `${d.name}'`, principal: d.principal, replica: this.newReplica(d.principal, { live: r.identity }) };
        twin.replica.receiveRecords(r.records());
        twin.replica.receiveStubs(r.stubs());
        this.devices.push(twin);
        this.log.push(`${d.name} cloned`);
      } else if (roll < 0.98) {
        const owner = this.devices[0]!;
        const victims = this.devices.filter((x) => x.principal !== owner.principal && !x.revoked);
        if (!victims.length || owner.replica.state().policy.writers.size < 3) return;
        const v = this.rng.pick(victims);
        owner.replica.revoke(v.principal);
        for (const x of this.devices) if (x.principal === v.principal) x.revoked = true;
        this.log.push(`d0 revokes ${v.name}`);
      }
    } catch (e) {
      if (e instanceof SyncError && e.code === "not_allowed") return; // a revoked device trying to write
      throw e;
    }
    for (const x of [d]) {
      const bad = checkInvariants(this.folder, x.replica.state());
      if (bad.length) throw new Error(`invariants broken on ${x.name}: ${bad.join("; ")}`);
    }
  }

  /** The network heals: everyone meets everyone and writers resolve, until nothing changes. Returns the rounds. */
  heal(): number {
    for (let round = 1; round <= 30; round++) {
      let moved = 0;
      for (const d of this.devices) this.rekeyIfNeeded(d);
      for (const a of this.devices) for (const b of this.devices) if (a !== b) moved += this.deliver(a, b, 1);
      let resolved = 0;
      for (const d of this.devices) resolved += d.replica.resolveConflicts();
      if (!moved && !resolved && this.devices.every((d) => !d.mustRekey)) return round;
    }
    throw new Error("the exchange did not settle in 30 rounds");
  }

  /** The checks of PLAN.md section 17 after healing; returns broken ones. */
  verify(): string[] {
    const out: string[] = [];
    const digests = new Set(this.devices.map((d) => viewDigest(d.replica.view())));
    if (digests.size !== 1) out.push(`replicas did not converge (${digests.size} views)`);
    for (const d of this.devices) {
      const st = d.replica.state();
      const bad = checkInvariants(this.folder, st);
      if (bad.length) out.push(`${d.name}: ${bad.join("; ")}`);
      if (st.conflicts.size && st.policy.writers.size) out.push(`${d.name}: ${st.conflicts.size} conflicts left`);
    }
    // no accepted version is lost unless a user replaced or deleted it knowingly
    const r = this.devices[0]!.replica;
    const st = r.state();
    const inView = new Set([...st.view.values()].map((e) => contentKey(e)));
    for (const h of st.accepted) {
      if (h.rec.kind !== "put" || h.rec.type !== "file") continue;
      const k = contentKey({ type: "file", size: h.rec.size ?? 0, mtime: 0, exec: !!h.rec.exec, sha256: h.rec.sha256!, chunks: [] });
      if (!inView.has(k) && !this.superseded.has(k)) out.push(`lost: ${h.rec.path} (${k.slice(0, 24)})`);
    }
    // (a content may stand both at its path and in a copy: a partial resolution made the copy before a later one let
    // that version win; nothing is lost and every replica agrees, so this is allowed - see PLAN.md 20)
    return out;
  }
}
