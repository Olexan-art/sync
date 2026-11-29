// Stage 0.4: replicas of a folder over a hromada mesh (PLAN.md 9). The mesh gives encrypted, authenticated connections
// between member devices; this adds four calls on top - additions only, the existing wire is untouched:
//   pvm-sync-hello  { folder, replica, sig }  -> { replica, sig }       who is which replica (signed by the replica key,
//                                                                        bound to the caller's device id)
//   pvm-sync-index  { folder, have }          -> { records, stubs, more } the signed records the caller lacks, a page
//   pvm-sync-chunk  { folder, sha }           -> { data } | { data: null } a chunk by SHA-256, from what is held here
//   pvm-sync-poke   { folder }                -> {}                       "I have news": the callee pulls
// Every call is answered only for a replica that has proven its key and may read the folder (SPEC 5.2, readers).
// The engine and the disk layer do not know about the mesh: anything with this shape works (MeshLike).
import { createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { fromHex, hex } from "../enc.js";
import { decodeHeader } from "../batch.js";
import { decodeLog, encodeItem, type LogItem } from "../disk/log.js";
import type { SyncFolder, SyncReport } from "../disk/folder.js";
import { actorKey } from "../vector.js";
import { SyncError } from "../replica.js";

/** What sync needs from a mesh (hromada's Mesh has it). */
export interface MeshLike {
  readonly id: string;
  readonly dev: string;
  members(): { dev: string }[];
  serve(method: string, check: (body: unknown) => boolean, fn: (member: { dev: string }, body: unknown) => unknown): void;
  call(target: string, method: string, body?: unknown, o?: { timeoutMs?: number }): Promise<unknown>;
  /** hromada 5.6+: told when members come and go; without it the link only polls. Returns the unsubscribe. */
  onMembers?(fn: (members: { dev: string }[]) => void): () => void;
}

export interface LinkOptions {
  /** How often the member list is looked at, and the folder synced if `every` is set (ms). */
  pollMs?: number;
  /** Sync the folder (scan, exchange, apply) this often (ms); 0: only when asked or poked. */
  every?: number;
  /** The largest page of records one call carries (bytes before base64). */
  pageBytes?: number;
  timeoutMs?: number;
  onError?: (e: unknown) => void;
}

const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const enc = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const isObj = (b: unknown): b is Record<string, unknown> => typeof b === "object" && b !== null && !Array.isArray(b);
const isHex = (s: unknown, n: number) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);

/** The links of a mesh, by folder id: the four calls are served once per mesh and dispatched by folder. */
const served = new WeakMap<MeshLike, Map<string, SyncLink>>();

function helloMessage(meshId: string, folderId: string, replica: string, dev: string): Uint8Array {
  return Buffer.concat([enc.encode("hromada-sync/1 hello\0"), enc.encode(meshId), Buffer.from([0]), Buffer.from(folderId, "hex"), Buffer.from(replica, "hex"), enc.encode(dev)]);
}

export class SyncLink {
  /** Member device -> the replica it proved to be (hello). */
  private readonly bound = new Map<string, string>();
  private readonly known = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private off?: () => void;
  private busy: Promise<unknown> = Promise.resolve();
  private stopped = false;
  readonly folderHex: string;

  constructor(readonly folder: SyncFolder, readonly mesh: MeshLike, private readonly o: LinkOptions = {}) {
    if (Buffer.from(folder.replica.meshId).toString("utf8") !== mesh.id) throw new SyncError("wrong_mesh", "the folder belongs to another mesh");
    this.folderHex = hex(folder.replica.folder.folderId);
    folder.useFetch((sha) => this.fetch(sha));
    let links = served.get(mesh);
    if (!links) {
      links = new Map();
      served.set(mesh, links);
      serveAll(mesh, links);
    }
    if (links.has(this.folderHex)) throw new SyncError("already_linked", "this folder is linked to this mesh already");
    links.set(this.folderHex, this);
    // the timer serves both: looking at the members and the periodic sync, whichever is more often
    this.timer = setInterval(() => void this.tick(), Math.min(o.pollMs ?? 2000, o.every || Number.POSITIVE_INFINITY));
    this.timer.unref?.();
    // a member that arrives is pulled from at once, not at the next poll
    if (typeof mesh.onMembers === "function") this.off = mesh.onMembers(() => void this.tick());
    void this.tick();
  }

  /** Stops serving and pulling this folder. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.off?.();
    served.get(this.mesh)?.delete(this.folderHex);
  }

  /** Replicas of this folder among the connected members (proven by hello). */
  peers(): { dev: string; replica: string }[] {
    const here = new Set(this.mesh.members().map((m) => m.dev));
    return [...this.bound].filter(([dev]) => here.has(dev)).map(([dev, replica]) => ({ dev, replica }));
  }

  // ---------- the loop ----------

  private seq<T>(f: () => Promise<T>): Promise<T> {
    const run = this.busy.then(f, f);
    this.busy = run.catch(() => {});
    return run;
  }

  private async tick() {
    if (this.stopped) return;
    try {
      const members = this.mesh.members().map((m) => m.dev);
      const fresh = members.filter((d) => !this.known.has(d));
      this.known.clear();
      for (const d of members) this.known.add(d);
      let unmet = false;
      for (const d of fresh) {
        const ok = await this.seq(async () => {
          const n = await this.pullFrom(d).catch(() => -1);
          if (n > 0) await this.afterPull(d, n);
          return n >= 0 && this.bound.has(d);
        });
        // no replica of the folder there yet (its link not started), or the pull failed: not met, try again
        if (!ok) {
          this.known.delete(d);
          unmet = true;
        }
      }
      // a hello can fail for a moment (a connection replaced, the other link not started yet): look again soon, then
      // less and less often, so a member is met even with no polling and no further member event
      if (unmet) this.retryLater();
      else this.retryMs = 0;
      if (this.o.every && Date.now() - this.lastSync >= this.o.every) await this.syncNow();
    } catch (e) {
      this.o.onError?.(e);
    }
  }
  private lastSync = 0;
  private retryMs = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryLater() {
    if (this.retryTimer || this.stopped) return;
    this.retryMs = Math.min(this.retryMs ? this.retryMs * 2 : 500, this.o.pollMs ?? 2000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.tick();
    }, this.retryMs);
    this.retryTimer.unref?.();
  }

  /** Scans the folder, tells the peers, takes what they have, applies it. */
  syncNow(): Promise<SyncReport> {
    return this.seq(async () => {
      this.lastSync = Date.now();
      const first = await this.folder.sync();
      for (const dev of this.mesh.members().map((m) => m.dev)) await this.pullFrom(dev).catch(() => undefined);
      const second = await this.folder.sync();
      if (first.recorded.length || second.recorded.length) await this.pokeAll();
      return merge(first, second);
    });
  }

  /** Something new came from `from`: apply it, and tell the other peers, so a change travels on through this replica
   * to members its author never meets. It ends: a peer that pulls nothing new pokes no one. */
  private async afterPull(from: string, n: number) {
    if (n <= 0 || this.stopped) return;
    await this.folder.sync().catch((e) => this.o.onError?.(e));
    await this.pokeAll(from);
  }

  private async pokeAll(except?: string) {
    for (const { dev } of this.peers()) if (dev !== except) await this.mesh.call(dev, "pvm-sync-poke", { folder: this.folderHex }, { timeoutMs: this.o.timeoutMs ?? 30_000 }).catch(() => {});
  }

  // ---------- the calling side ----------

  private async hello(dev: string, again = false): Promise<boolean> {
    if (this.bound.has(dev) && !again) return true;
    const me = hex(this.folder.replica.replicaId);
    const sig = edSign(null, helloMessage(this.mesh.id, this.folderHex, me, this.mesh.dev), this.folder.replica.identity.key.priv);
    let r: unknown;
    try {
      r = await this.mesh.call(dev, "pvm-sync-hello", { folder: this.folderHex, replica: me, sig: b64(sig) }, { timeoutMs: this.o.timeoutMs ?? 30_000 });
    } catch {
      return false; // no replica of this folder there
    }
    if (!isObj(r) || !isHex(r.replica, 64) || typeof r.sig !== "string") return false;
    if (!verifyHello(this.mesh.id, this.folderHex, r.replica as string, dev, unb64(r.sig))) return false;
    this.bound.set(dev, r.replica as string);
    return true;
  }

  /** Takes every record and stub `dev` has that this replica lacks, page by page. */
  async pullFrom(dev: string, helloAgain = false): Promise<number> {
    if (!(await this.hello(dev, helloAgain))) return 0;
    let total = 0;
    const full = new Set<string>(); // actors where the two hold different branches (a clone): everything is asked for
    for (let page = 0; page < 10_000; page++) {
      const have = this.folder.replica.coverage();
      for (const a of full) delete have[a];
      const digest = this.folder.replica.digests(have);
      const r = await this.mesh.call(dev, "pvm-sync-index", { folder: this.folderHex, have, digest, full: [...full] }, { timeoutMs: this.o.timeoutMs ?? 60_000 });
      if (!isObj(r) || !Array.isArray(r.items)) throw new SyncError("bad_answer", "pvm-sync-index");
      const items: LogItem[] = [];
      for (const x of r.items) if (typeof x === "string") items.push(...decodeLog(unb64(x)).items);
      const recs = items.filter((x): x is Extract<LogItem, { kind: "record" }> => x.kind === "record");
      const stubs = items.filter((x): x is Extract<LogItem, { kind: "stub" }> => x.kind === "stub").map((x) => x.stub);
      const n = await this.folder.receive(recs, stubs);
      total += n;
      // the peer holds less of an actor than this replica: it sent its digest over what it holds, to compare here
      let forked = false;
      if (isObj(r.check)) {
        const theirs = Object.entries(r.check as Record<string, unknown>).filter((e): e is [string, { n: number; d: string }] => isObj(e[1]) && Number.isSafeInteger(e[1].n) && typeof e[1].d === "string");
        const mine = this.folder.replica.digests(Object.fromEntries(theirs.map(([a, c]) => [a, c.n])));
        for (const [a, c] of theirs) if (!full.has(a) && mine[a] !== c.d) {
          full.add(a);
          forked = true;
        }
      }
      if (forked) continue;
      if (!r.more || n === 0) break;
    }
    return total;
  }

  /** A chunk from the peers, the least recently failed first; checked by the folder. */
  private async fetch(sha: Uint8Array): Promise<Uint8Array | undefined> {
    for (const { dev } of this.peers()) {
      try {
        const r = await this.mesh.call(dev, "pvm-sync-chunk", { folder: this.folderHex, sha: hex(sha) }, { timeoutMs: this.o.timeoutMs ?? 60_000 });
        if (isObj(r) && typeof r.data === "string") return unb64(r.data);
      } catch {
        // gone or refused: the next one
      }
    }
    return undefined;
  }

  // ---------- the serving side ----------

  /** May the replica this member proved to be read the folder? */
  allowed(dev: string): boolean {
    const replica = this.bound.get(dev);
    if (!replica) return false;
    return this.folder.replica.mayRead(replica);
  }

  answerHello(dev: string, body: Record<string, unknown>): unknown {
    if (!isHex(body.replica, 64) || typeof body.sig !== "string") throw new SyncError("bad_hello");
    if (!verifyHello(this.mesh.id, this.folderHex, body.replica as string, dev, unb64(body.sig))) throw new SyncError("bad_hello", "the signature does not prove the replica key");
    const first = !this.bound.has(dev);
    this.bound.set(dev, body.replica as string);
    // a replica of this folder just proved itself: take what it has too (it may have come up after this link looked)
    // with a hello of its own first: the caller binds this device only when it reads the answer, which may come later
    if (first && !this.stopped && this.allowed(dev)) void this.seq(async () => this.afterPull(dev, await this.pullFrom(dev, true).catch(() => 0)));
    const me = hex(this.folder.replica.replicaId);
    const sig = edSign(null, helloMessage(this.mesh.id, this.folderHex, me, this.mesh.dev), this.folder.replica.identity.key.priv);
    return { replica: me, sig: b64(sig) };
  }

  async answerIndex(dev: string, body: Record<string, unknown>): Promise<unknown> {
    if (!this.allowed(dev)) throw new SyncError("not_allowed", "this replica may not read the folder");
    await this.folder.persist();
    const have = { ...(isObj(body.have) ? (body.have as Record<string, unknown>) : {}) };
    const replica = this.folder.replica;
    const mine = replica.coverage();
    // SPEC 6: counters alone cannot show a clone's branch the caller lacks below its cursor. Where this replica holds as
    // far as the caller, it compares digests over the caller's range and sends the whole actor if they differ; where it
    // holds less, it answers its own digest so the caller compares (and asks for the actor in full)
    const ranges = Object.fromEntries(Object.entries(have).filter((e): e is [string, number] => Number.isSafeInteger(e[1]) && (e[1] as number) > 0));
    const level = Object.fromEntries(Object.entries(ranges).map(([a, n]) => [a, Math.min(n, mine[a] ?? 0)]));
    const ours = replica.digests(level);
    const claimed = isObj(body.digest) ? (body.digest as Record<string, unknown>) : {};
    const check: Record<string, { n: number; d: string }> = {};
    for (const [a, n] of Object.entries(ranges)) {
      if (!ours[a]) continue;
      if (level[a] === n) {
        if (typeof claimed[a] === "string" && claimed[a] !== ours[a]) delete have[a];
      } else check[a] = { n: level[a]!, d: ours[a]! };
    }
    if (Array.isArray(body.full)) for (const a of body.full) if (typeof a === "string") delete have[a];
    const past = (k: string, counter: number) => counter > (typeof have[k] === "number" ? (have[k] as number) : 0);
    const items: string[] = [];
    let bytes = 0;
    const limit = this.o.pageBytes ?? 4 * 1024 * 1024;
    let more = false;
    const push = (it: LogItem) => {
      const b = encodeItem(it);
      if (bytes + b.length > limit && items.length) {
        more = true;
        return false;
      }
      bytes += b.length;
      items.push(b64(b));
      return true;
    };
    // records in counter order per actor, so the other side can use them as they come (SPEC 5.0)
    const recs = this.folder.replica.records().map((r) => ({ r, rec: decodeHeader(r.proof.headerBytes), i: r.proof.leafIndex }));
    recs.sort((x, y) => x.rec.firstCounter + x.i - (y.rec.firstCounter + y.i));
    for (const x of recs) {
      const k = actorKey(x.rec);
      if (!past(k, x.rec.firstCounter + x.i)) continue;
      if (!push({ kind: "record", ...x.r })) break;
    }
    if (!more)
      for (const s of this.folder.replica.stubs()) {
        const h = decodeHeader(s.proof.headerBytes);
        if (!past(actorKey(h), h.firstCounter + s.proof.leafIndex)) continue;
        if (!push({ kind: "stub", stub: s })) break;
      }
    return { items, more, check };
  }

  async answerChunk(dev: string, body: Record<string, unknown>): Promise<unknown> {
    if (!this.allowed(dev)) throw new SyncError("not_allowed", "this replica may not read the folder");
    if (!isHex(body.sha, 64)) throw new SyncError("bad_request");
    const b = await this.folder.localChunk(fromHex(body.sha as string));
    return { data: b ? b64(b) : null };
  }

  answerPoke(dev: string): unknown {
    if (this.allowed(dev)) void this.seq(async () => this.afterPull(dev, await this.pullFrom(dev).catch(() => 0)));
    return {};
  }
}

function verifyHello(meshId: string, folderId: string, replica: string, dev: string, sig: Uint8Array): boolean {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(replica, "hex")]), format: "der", type: "spki" });
    return sig.length === 64 && edVerify(null, helloMessage(meshId, folderId, replica, dev), key, sig);
  } catch {
    return false;
  }
}

function serveAll(mesh: MeshLike, links: Map<string, SyncLink>) {
  const link = (body: unknown) => {
    if (!isObj(body) || !isHex(body.folder, 32)) throw new SyncError("bad_request");
    const l = links.get(body.folder as string);
    if (!l) throw new SyncError("no_folder", "no replica of that folder here");
    return l;
  };
  mesh.serve("pvm-sync-hello", isObj, (m, b) => link(b).answerHello(m.dev, b as Record<string, unknown>));
  mesh.serve("pvm-sync-index", isObj, (m, b) => link(b).answerIndex(m.dev, b as Record<string, unknown>));
  mesh.serve("pvm-sync-chunk", isObj, (m, b) => link(b).answerChunk(m.dev, b as Record<string, unknown>));
  mesh.serve("pvm-sync-poke", isObj, (m, b) => link(b).answerPoke(m.dev));
}

function merge(a: SyncReport, b: SyncReport): SyncReport {
  return { recorded: [...a.recorded, ...b.recorded], applied: [...a.applied, ...b.applied], trashed: [...a.trashed, ...b.trashed], skipped: [...a.skipped, ...b.skipped] };
}

/** Links a synced folder to a mesh: serves it to the members that may read it, and pulls from them. */
export function linkFolder(folder: SyncFolder, mesh: MeshLike, o: LinkOptions = {}): SyncLink {
  return new SyncLink(folder, mesh, o);
}
