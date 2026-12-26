// Stage 0.4: replicas of a folder over a hromada mesh (PLAN.md 9). The mesh gives encrypted, authenticated connections
// between member devices; this adds four calls on top - additions only, the existing wire is untouched:
//   pvm-sync-hello  { folder, replica, sig }  -> { replica, sig }       who is which replica (signed by the replica key,
//                                                                        bound to the caller's device id)
//   pvm-sync-index  { folder, have }          -> { records, stubs, more } the signed records the caller lacks, a page
//                   (0.7: again - the caller asks again for bytes it could not get; without it, a record of a file whose
//                   bytes are still on their way here is given only when they are here)
//   pvm-sync-chunk  { folder, sha, now? }     -> { data } | { data: null } a chunk by SHA-256, from what is held here
//                   (0.7: now - answer at once; without it, a chunk about to arrive here is waited for, a little)
//   pvm-sync-poke   { folder }                -> {}                       "I have news": the callee pulls
// 0.5 adds one (PLAN.md 4, invitations):
//   pvm-sync-offer  { folder, owner, mode, rights, until?, label?, limits? } -> {} | { already } | { refused }
//                   (0.6.4: limits - the owner's signed limits, FolderOptions.limits)
//                                                                        an owner invites this device to a folder
// Every call but the offer is answered only for a replica that has proven its key and may read the folder (SPEC 5.2,
// readers). An offer writes nothing: the program is told (onOffer) and joins only if it calls accept().
// The engine and the disk layer do not know about the mesh: anything with this shape works (MeshLike).
import { createHash, createPublicKey, sign as edSign, verify as edVerify } from "node:crypto";
import { fromHex, hex } from "../enc.js";
import { decodeHeader } from "../batch.js";
import { decodeLog, encodeItem, type LogItem } from "../disk/log.js";
import { SyncFolder, mergeReports, type FolderMode, type FolderOptions, type SyncReport } from "../disk/folder.js";
import { watchFolder, type FolderWatcher, type WatchOptions } from "../disk/watch.js";
import { RIGHTS, decodeRecord } from "../record.js";
import { actorKey } from "../vector.js";
import { SyncError } from "../replica.js";
import { principalOf } from "../state.js";
import { verifyLimits, type FolderLimits, type SignedLimits } from "../disk/limits.js";

/** What sync needs from a mesh (hromada's Mesh has it). */
export interface MeshLike {
  readonly id: string;
  readonly dev: string;
  members(): { dev: string; name?: string }[];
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
  /** Whom this replica works with, by member name or device id: `{ nas: "receive", laptop: "both", guest: { mode:
   * "receive", until } }`. On an owner, every member named here is invited (the mode it is offered decides its rights:
   * `receive` reads, `both` and `send` also write; `until` ends them). On any replica it is also whom it serves: with
   * it set, only the members named here and the folder's owners are served. Without it: everyone the folder allows. */
  with?: WithPolicy;
  /** A name for the folder shown to the members it is offered to. */
  label?: string;
  /** 0.6: watch the folder and sync what changes (debounced), with its options; without it, sync runs on `every`,
   * on a poke and when asked. */
  watch?: boolean | Omit<WatchOptions, "onChange">;
}

export type WithPolicy = Record<string, FolderMode | { mode: FolderMode; until?: number }>;

/** An invitation to a folder, as the invited device sees it. */
export interface Offer {
  /** Folder id (hex). */
  folder: string;
  /** The folder's owner (hex). */
  owner: string;
  /** The device that sent it, and its name in the mesh. */
  from: string;
  fromName?: string;
  /** The mode it is offered in, the rights that come with it (bits of RIGHTS), and until when (ms since 1970). */
  mode: FolderMode;
  rights: number;
  until?: number;
  label?: string;
  /** 0.6.4: the limits the owner signed (checked again when the folder is joined). */
  limits?: SignedLimits;
}

export interface ShareOptions {
  /** The mode offered (default `both`): `receive` gives reading, `both` and `send` reading and writing. */
  mode?: FolderMode;
  /** The rights end at this time (ms since 1970). */
  until?: number;
  label?: string;
}

/** How long an offer waits for the invited device's replica to say hello. */
const OFFER_MS = 7 * 24 * 3600_000;
const MODES: readonly string[] = ["both", "send", "receive"];
const rightsFor = (mode: FolderMode) => (mode === "receive" ? RIGHTS.read : RIGHTS.read | RIGHTS.write);

const SPKI = Buffer.from("302a300506032b6570032100", "hex");
const enc = new TextEncoder();
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
const isObj = (b: unknown): b is Record<string, unknown> => typeof b === "object" && b !== null && !Array.isArray(b);
const isHex = (s: unknown, n: number) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);

/** The links of a mesh, by folder id: the calls are served once per mesh and dispatched by folder. */
const served = new WeakMap<MeshLike, Map<string, SyncLink>>();
/** Who on this side wants to hear about offers, per mesh. */
const offerListeners = new WeakMap<MeshLike, Set<(o: Offer) => void>>();

function linksOf(mesh: MeshLike): Map<string, SyncLink> {
  let links = served.get(mesh);
  if (!links) {
    links = new Map();
    served.set(mesh, links);
    serveAll(mesh, links);
  }
  return links;
}

/** hromada counts 2000 messages a second from a peer (and 4000 at once) and, before 5.9, ends the connection past
 * that: chunks are asked of one device at half that rate at most, by all folders together. */
const CHUNKS_A_SECOND = 1000;
const paces = new WeakMap<MeshLike, Map<string, number>>();
async function pace(mesh: MeshLike, dev: string) {
  let of = paces.get(mesh);
  if (!of) {
    of = new Map();
    paces.set(mesh, of);
  }
  const now = performance.now();
  // when the next one is due; up to a second's worth may go at once
  const due = Math.max(of.get(dev) ?? 0, now - 1000) + 1000 / CHUNKS_A_SECOND;
  of.set(dev, due);
  if (due > now) await new Promise((r) => setTimeout(r, due - now));
}

/** How long a peer before 0.7 is kept waiting for a chunk that is on its way here, and how long it is not after that
 * was in vain. */
const EXPECT_MS = 10_000;
const NO_EXPECT_MS = 60_000;
/** Files no peer had whole are tried again this soon while a peer is there, then less and less often. */
const TRY_MS = 5000;
const TRY_MOST_MS = 5 * 60_000;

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
    const links = linksOf(mesh);
    if (links.has(this.folderHex)) throw new SyncError("already_linked", "this folder is linked to this mesh already");
    links.set(this.folderHex, this);
    // the timer serves both: looking at the members and the periodic sync, whichever is more often
    this.timer = setInterval(() => void this.tick(), Math.min(o.pollMs ?? 2000, o.every || Number.POSITIVE_INFINITY));
    this.timer.unref?.();
    // a member that arrives is pulled from at once, not at the next poll
    if (typeof mesh.onMembers === "function") this.off = mesh.onMembers(() => void this.tick());
    if (o.watch) this.watcher = watchFolder(folder, { ...(o.onError ? { onError: o.onError } : {}), ...(typeof o.watch === "object" ? o.watch : {}), onChange: (paths) => this.go(paths ? { paths } : {}) });
    // 0.6.6: and one whole pass at the start - what changed while nothing watched (the program was closed) is no event
    if (this.watcher) void this.go().catch((e) => this.o.onError?.(e));
    void this.tick();
  }

  /** Stops serving and pulling this folder. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.off?.();
    void this.watcher?.close();
    served.get(this.mesh)?.delete(this.folderHex);
  }
  private watcher?: FolderWatcher;

  /** Stops the link and closes the folder. */
  async close(): Promise<void> {
    this.stop();
    await this.watcher?.close();
    await this.busy;
    await this.folder.close();
  }

  // ---------- invitations and whom this replica works with ----------

  /** Owner devices offered the folder, waiting for their replica's hello: dev -> what it was offered. */
  private readonly offered = new Map<string, { rights: number; until?: number; at: number }>();
  /** Members invited by `with` in this run (each once). */
  private readonly invited = new Set<string>();

  /** Owners: invites the member `dev` to this folder. Nothing is granted yet: the rights go to the replica that device
   * says hello with, once it has accepted (within a week). */
  async share(dev: string, o: ShareOptions = {}): Promise<void> {
    if (!this.folder.replica.isOwner()) throw new SyncError("not_owner", "only an owner of the folder invites");
    const mode = o.mode ?? "both";
    if (!MODES.includes(mode)) throw new SyncError("bad_mode", String(mode));
    if (o.until !== undefined && !(Number.isSafeInteger(o.until) && o.until > 0)) throw new SyncError("bad_until", String(o.until));
    const rights = rightsFor(mode);
    this.offered.set(dev, { rights, ...(o.until ? { until: o.until } : {}), at: Date.now() });
    const label = o.label ?? this.o.label;
    const limits = this.folder.signedLimits;
    const r = await this.mesh.call(dev, "pvm-sync-offer", { folder: this.folderHex, owner: this.folder.replica.folder.owner, mode, rights, ...(o.until ? { until: o.until } : {}), ...(label ? { label: label.slice(0, 200) } : {}), ...(limits ? { limits } : {}) }, { timeoutMs: this.o.timeoutMs ?? 30_000 });
    if (isObj(r) && r.refused) {
      this.offered.delete(dev);
      throw new SyncError("offer_refused", `the device takes no invitations (${String(r.refused)})`);
    }
    // a replica of the folder runs there already (accepted earlier, its rights not given yet): meet it now
    if (isObj(r) && r.already) await this.seq(async () => this.afterPull(dev, await this.pullFrom(dev, true).catch(() => 0)));
  }

  // ---------- 0.6.4: what a member may do, now ----------

  /** The replica a member device proved to be (its hello) - undefined before it said hello. */
  replicaOf(dev: string): string | undefined {
    return this.bound.get(dev);
  }
  /** May the member `dev` write to the folder now (its replica's rights, not revoked, no `until` passed)? False for
   * a device whose replica is not known yet. An app checks it for what goes around sync (two editors joined live). */
  canWrite(dev: string, now = Date.now()): boolean {
    const r = this.bound.get(dev);
    return r !== undefined && this.folder.replica.mayWrite(principalOf(this.folder.replica.folder, fromHex(r)), now);
  }
  /** May the member `dev` read the folder now? */
  canRead(dev: string, now = Date.now()): boolean {
    const r = this.bound.get(dev);
    return r !== undefined && this.folder.replica.mayRead(principalOf(this.folder.replica.folder, fromHex(r)), now);
  }

  /** The entry of `with` for a member, by device id or by its name (a name two members share matches neither). */
  private policyFor(dev: string): { mode: FolderMode; until?: number } | undefined {
    const w = this.o.with;
    if (!w) return undefined;
    let v = Object.hasOwn(w, dev) ? w[dev] : undefined;
    if (v === undefined) {
      const members = this.mesh.members();
      const name = members.find((m) => m.dev === dev)?.name;
      if (name === undefined || !Object.hasOwn(w, name)) return undefined;
      if (members.filter((m) => m.name === name).length > 1) {
        this.o.onError?.(new SyncError("duplicate_name", `two members are named "${name}": use their device ids in "with"`));
        return undefined;
      }
      v = w[name];
    }
    return typeof v === "string" ? { mode: v } : v;
  }

  /** Owners with `with`: invite the members named there whose replica is not yet allowed in. */
  private async inviteNamed() {
    if (!this.o.with || !this.folder.replica.isOwner()) return;
    for (const { dev } of this.mesh.members()) {
      if (this.invited.has(dev) || this.allowed(dev)) continue;
      const p = this.policyFor(dev);
      if (!p) continue;
      this.invited.add(dev);
      await this.share(dev, p).catch((e) => this.o.onError?.(e));
    }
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
          else if (n === 0) await this.goOn();
          const met = n >= 0 && this.bound.has(d);
          // 0.6.3: and it takes what this replica has: what was recorded here while the two were apart (a laptop that
          // changed network) went to no one - and the other side may never have seen this one leave (its connection was
          // replaced, not lost), so it would not ask before its next full pass
          if (met) await this.mesh.call(d, "pvm-sync-poke", { folder: this.folderHex }, { timeoutMs: this.o.timeoutMs ?? 30_000 }).catch(() => {});
          return met;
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
      await this.inviteNamed();
      // one at a time, the interval counted from the end of a pass: a pass longer than `every` must not line up others
      if (this.o.every && !this.periodic && Date.now() - this.lastSync >= this.o.every) {
        this.periodic = true;
        await this.go().finally(() => {
          this.periodic = false;
          this.lastSync = Date.now();
        });
      }
      if (this.folder.incomplete && performance.now() >= this.tryAt && this.peers().length) {
        this.tryMs = Math.min(this.tryMs ? this.tryMs * 2 : TRY_MS, TRY_MOST_MS);
        this.tryAt = performance.now() + this.tryMs;
        await this.seq(() => this.goOn());
      }
      await this.pokeOwed();
      await this.folder.tidy();
    } catch (e) {
      this.o.onError?.(e);
    }
  }
  private lastSync = 0;
  private tryMs = 0;
  private tryAt = 0;
  private periodic = false;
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

  /** Scans the folder, tells the peers, takes what they have, applies it. 0.7: ends when large files are in place
   * too; what else changes meanwhile does not wait for them. */
  async syncNow(o: { paths?: readonly string[]; confirmMass?: boolean } = {}): Promise<SyncReport> {
    return this.rest(await this.pass(o));
  }

  private pass(o: { paths?: readonly string[]; confirmMass?: boolean }): Promise<SyncReport> {
    return this.seq(async () => {
      this.lastSync = Date.now();
      const first = await this.folder.sync({ ...o, wait: false });
      for (const dev of this.mesh.members().map((m) => m.dev)) await this.pullFrom(dev).catch(() => undefined);
      // the second pass applies what the pulls brought; the disk was just looked at - no second scan (a file made since
      // then is never written over: materialize looks before it puts one in place)
      const second = await this.folder.sync({ ...o, paths: [], wait: false });
      if (first.recorded.length || second.recorded.length || first.expired) await this.pokeAll();
      return mergeReports(first, second);
    });
  }

  /** The large files a pass left on their way: when they are here, the others are told - a member may have looked here
   * for them already, in vain. */
  private async rest(p: SyncReport): Promise<SyncReport> {
    const r = await this.folder.finish(p).finally(() => this.pokeOwed());
    if (!this.folder.incomplete) this.tryMs = 0;
    if (r.applied.length + r.recorded.length > p.applied.length + p.recorded.length && !this.stopped) await this.pokeAll();
    return r;
  }
  /** A pass by the link itself: nothing waits for its large files. */
  private async go(o: { paths?: readonly string[] } = {}): Promise<SyncReport> {
    const p = await this.pass(o);
    void this.rest(p).catch((e) => this.o.onError?.(e));
    return p;
  }

  /** Something new came from `from`: apply it, and tell the other peers, so a change travels on through this replica
   * to members its author never meets. It ends: a peer that pulls nothing new pokes no one. */
  private async afterPull(from: string, n: number) {
    if (this.stopped) return;
    if (n <= 0) return this.goOn();
    try {
      const p = await this.folder.sync({ wait: false });
      void this.rest(p).catch((e) => this.o.onError?.(e));
    } catch (e) {
      this.o.onError?.(e);
    }
    await this.pokeAll(from);
  }

  /** Nothing new to know, but a file still waits for bytes no peer had: they may be there now. */
  private async goOn() {
    if (this.stopped || !this.folder.incomplete) return;
    try {
      void this.rest(await this.folder.sync({ paths: [], wait: false })).catch((e) => this.o.onError?.(e));
    } catch (e) {
      this.o.onError?.(e);
    }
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
    await this.admit(dev, r.replica as string);
    return true;
  }

  /** The replica of a device this owner invited proved itself (a hello either way): it accepted, so its key gets what
   * was offered - once, and only within a week. The offer is bound to the device the mesh authenticated, the replica
   * key to that device by the signed hello. */
  private async admit(dev: string, replica: string) {
    const offer = this.offered.get(dev);
    if (!offer || this.stopped || !this.folder.replica.isOwner() || this.folder.replica.mayRead(replica)) return;
    this.offered.delete(dev);
    if (Date.now() - offer.at < OFFER_MS) await this.folder.grant(replica, offer.rights, offer.until);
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
      const r = await this.mesh.call(dev, "pvm-sync-index", { folder: this.folderHex, have, digest, full: [...full], again: true }, { timeoutMs: this.o.timeoutMs ?? 60_000 });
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

  /** The peer that gave the last chunk: asked first. */
  private giver?: string;
  /** A chunk from the peers; one whose bytes are not the chunk's gives nothing. */
  private async fetch(sha: Uint8Array): Promise<Uint8Array | undefined> {
    const devs = this.peers().map((p) => p.dev);
    if (this.giver !== undefined && devs.includes(this.giver)) devs.unshift(...devs.splice(devs.indexOf(this.giver), 1));
    for (const dev of devs) {
      if (this.stopped) return undefined;
      try {
        await pace(this.mesh, dev);
        const r = await this.mesh.call(dev, "pvm-sync-chunk", { folder: this.folderHex, sha: hex(sha), now: true }, { timeoutMs: this.o.timeoutMs ?? 60_000 });
        if (!isObj(r) || typeof r.data !== "string") continue;
        const b = unb64(r.data);
        if (!createHash("sha256").update(b).digest().equals(sha)) continue;
        this.giver = dev;
        return b;
      } catch {
        // gone or refused: the next one
      }
    }
    return undefined;
  }

  // ---------- the serving side ----------

  /** May the replica this member proved to be read the folder - and, with `with` set, is the member one this replica
   * works with (or an owner's replica)? */
  allowed(dev: string): boolean {
    const replica = this.bound.get(dev);
    if (!replica) return false;
    if (!this.folder.replica.mayRead(replica)) return false;
    return !this.o.with || this.folder.replica.state().policy.owners.has(replica) || this.policyFor(dev) !== undefined;
  }

  async answerHello(dev: string, body: Record<string, unknown>): Promise<unknown> {
    if (!isHex(body.replica, 64) || typeof body.sig !== "string") throw new SyncError("bad_hello");
    if (!verifyHello(this.mesh.id, this.folderHex, body.replica as string, dev, unb64(body.sig))) throw new SyncError("bad_hello", "the signature does not prove the replica key");
    const first = !this.bound.has(dev);
    this.bound.set(dev, body.replica as string);
    await this.admit(dev, body.replica as string);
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
    // a replica before 0.7 asks for a file's bytes once, when it hears of the file, and not again until something else
    // changes: told of one that is still on its way here, it could be left without it. It is told when the file is here
    // (as a relay before 0.7 did, which said nothing while it fetched), and of what the same author wrote after it then
    const coming = body.again === true ? new Set<string>() : this.folder.coming();
    const held = new Set<string>();
    for (const x of recs) {
      const k = actorKey(x.rec);
      if (!past(k, x.rec.firstCounter + x.i)) continue;
      if (held.has(k)) continue;
      if (coming.size) {
        const rec = decodeRecord(x.r.bytes);
        if (rec.sha256 && coming.has(hex(rec.sha256))) {
          held.add(k);
          continue;
        }
      }
      if (!push({ kind: "record", ...x.r })) break;
    }
    if (!more)
      for (const s of this.folder.replica.stubs()) {
        const h = decodeHeader(s.proof.headerBytes);
        if (held.has(actorKey(h)) || !past(actorKey(h), h.firstCounter + s.proof.leafIndex)) continue;
        if (!push({ kind: "stub", stub: s })) break;
      }
    if (held.size) this.owed.set(dev, coming);
    return { items, more, check };
  }
  /** Replicas before 0.7 that were not told everything, and the files that were on their way then. */
  private readonly owed = new Map<string, Set<string>>();
  /** Tells them there is more, once one of those files is here (or is not coming after all). */
  private async pokeOwed() {
    if (!this.owed.size || this.stopped) return;
    const coming = this.folder.coming();
    for (const [dev, then] of [...this.owed]) {
      if ([...then].every((x) => coming.has(x))) continue;
      this.owed.delete(dev);
      await this.mesh.call(dev, "pvm-sync-poke", { folder: this.folderHex }, { timeoutMs: this.o.timeoutMs ?? 30_000 }).catch(() => {});
    }
  }

  async answerChunk(dev: string, body: Record<string, unknown>): Promise<unknown> {
    if (!this.allowed(dev)) throw new SyncError("not_allowed", "this replica may not read the folder");
    if (!isHex(body.sha, 64)) throw new SyncError("bad_request");
    const sha = fromHex(body.sha as string);
    let b = await this.folder.localChunk(sha);
    // a replica before 0.7 asks for each chunk once and does not come back for it (it may know of the file from another
    // member): one that is on its way here is waited for
    if (!b && body.now !== true && performance.now() >= (this.inVain.get(dev) ?? 0)) {
      const end = performance.now() + EXPECT_MS;
      while (!b && !this.stopped && this.folder.expects(sha)) {
        if (performance.now() >= end) {
          this.inVain.set(dev, performance.now() + NO_EXPECT_MS);
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
        b = await this.folder.localChunk(sha);
      }
    }
    // put in place between the look and here: it was not found under its old name, and is under the new one
    b ??= await this.folder.localChunk(sha);
    return { data: b ? b64(b) : null };
  }
  private readonly inVain = new Map<string, number>();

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
  mesh.serve("pvm-sync-offer", isObj, (m, b) => answerOffer(mesh, links, m.dev, b as Record<string, unknown>));
}

function answerOffer(mesh: MeshLike, links: Map<string, SyncLink>, from: string, b: Record<string, unknown>): unknown {
  if (!isHex(b.folder, 32) || !isHex(b.owner, 64) || typeof b.mode !== "string" || !MODES.includes(b.mode)) throw new SyncError("bad_request");
  if (!Number.isSafeInteger(b.rights) || (b.rights as number) <= 0 || (b.rights as number) > 15) throw new SyncError("bad_request");
  if (b.until !== undefined && !(Number.isSafeInteger(b.until) && (b.until as number) > 0)) throw new SyncError("bad_request");
  if (b.label !== undefined && typeof b.label !== "string") throw new SyncError("bad_request");
  // 0.6.4: limits that are not the owner's are refused here already (joining checks them again)
  if (b.limits !== undefined && !verifyLimits(fromHex(b.folder as string), b.owner as string, b.limits)) throw new SyncError("bad_request");
  if (links.has(b.folder as string)) return { already: true }; // a replica of it runs here: its hello will do
  const fns = offerListeners.get(mesh);
  if (!fns?.size) return { refused: "no_listener" }; // an answer, not an error: the mesh passes errors on as "failed"
  const fromName = mesh.members().find((m) => m.dev === from)?.name;
  const offer: Offer = { folder: b.folder as string, owner: b.owner as string, from, ...(fromName !== undefined ? { fromName } : {}), mode: b.mode as FolderMode, rights: b.rights as number, ...(b.until ? { until: b.until as number } : {}), ...(b.label ? { label: (b.label as string).slice(0, 200) } : {}), ...(b.limits !== undefined ? { limits: b.limits as SignedLimits } : {}) };
  for (const fn of fns) {
    try {
      fn(offer);
    } catch {
      // a listener's own failure is its own
    }
  }
  return {};
}

/** Hears the invitations that come to this device. Nothing is written until the program calls `accept`. Returns the
 * unsubscribe; with no listener, offers are refused. */
export function onOffer(mesh: MeshLike, fn: (offer: Offer) => void): () => void {
  linksOf(mesh);
  let fns = offerListeners.get(mesh);
  if (!fns) {
    fns = new Set();
    offerListeners.set(mesh, fns);
  }
  fns.add(fn);
  return () => void fns.delete(fn);
}

/** Accepts an invitation: makes `path` (an existing, empty or not, folder that is not synced yet) a replica of the
 * folder offered and links it. The owner grants the rights offered when this replica first says hello. */
export async function accept(mesh: MeshLike, offer: Offer, o: LinkOptions & { path: string; mode?: FolderMode; stateDir?: string; trashBurstMs?: number; trashKeepMs?: number; hold?: (path: string) => boolean; beforeApply?: FolderOptions["beforeApply"] }): Promise<SyncLink> {
  const { path, mode, stateDir, trashBurstMs, trashKeepMs, hold, beforeApply, ...link } = o;
  const folder = await SyncFolder.join(path, { meshId: new TextEncoder().encode(mesh.id), folderId: fromHex(offer.folder), owner: offer.owner, mode: mode ?? offer.mode, ...(stateDir ? { stateDir } : {}), ...(trashBurstMs ? { trashBurstMs } : {}), ...(trashKeepMs !== undefined ? { trashKeepMs } : {}), ...(hold ? { hold } : {}), ...(beforeApply ? { beforeApply } : {}), ...(offer.limits ? { limits: offer.limits } : {}) });
  try {
    return new SyncLink(folder, mesh, link);
  } catch (e) {
    await folder.close();
    throw e;
  }
}

/** One call for a folder on a mesh (PLAN.md 15): opens the synced folder at `path`, or makes it a new folder whose owner
 * is this replica, and links it. With `id` (the folder id, hex) it only opens: a missing marker is an error, never a
 * new folder (an unmounted disk must not become an empty folder). */
export async function syncFolder(mesh: MeshLike, o: LinkOptions & { path: string; id?: string; mode?: FolderMode; stateDir?: string; confirmRoot?: boolean; trashBurstMs?: number; trashKeepMs?: number; hold?: (path: string) => boolean; beforeApply?: FolderOptions["beforeApply"]; /** 0.6.4: for a new folder, the limits its owner sets (signed) before anyone is invited */ limits?: FolderLimits }): Promise<SyncLink> {
  const { path, id, mode, stateDir, confirmRoot, trashBurstMs, trashKeepMs, hold, beforeApply, limits, ...link } = o;
  const fo = { meshId: new TextEncoder().encode(mesh.id), ...(mode ? { mode } : {}), ...(stateDir ? { stateDir } : {}), ...(confirmRoot ? { confirmRoot } : {}), ...(trashBurstMs ? { trashBurstMs } : {}), ...(trashKeepMs !== undefined ? { trashKeepMs } : {}), ...(hold ? { hold } : {}), ...(beforeApply ? { beforeApply } : {}) };
  let folder: SyncFolder;
  try {
    folder = await SyncFolder.open(path, fo);
  } catch (e) {
    if (id !== undefined || !(e instanceof SyncError) || e.code !== "no_marker") throw e;
    folder = await SyncFolder.create(path, fo);
    if (limits) await folder.setLimits(limits);
  }
  if (id !== undefined && hex(folder.replica.folder.folderId) !== id.toLowerCase()) {
    await folder.close();
    throw new SyncError("wrong_folder", `${path} holds another folder`);
  }
  try {
    return new SyncLink(folder, mesh, link);
  } catch (e) {
    await folder.close();
    throw e;
  }
}

/** Links a synced folder to a mesh: serves it to the members that may read it, and pulls from them. */
export function linkFolder(folder: SyncFolder, mesh: MeshLike, o: LinkOptions = {}): SyncLink {
  return new SyncLink(folder, mesh, o);
}
