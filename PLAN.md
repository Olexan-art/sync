# @hromada/sync - plan for v1

Status: agreed after five review rounds (2026-11-29). The wire and log format of 0.1 is specified in [SPEC.md](SPEC.md).

## 0. What it is

`@hromada/sync` keeps folders the same on your machines over the hromada encrypted mesh: no server, no cloud, no
account, no open port. Only changed parts of files travel; renames and moves cost no file data; parallel edits, deletes
and failed writes never lose a version that sync has secured.

It is **peer-to-peer folder sync as a library, not an application**: a few lines put a synced folder into your own Node
service, and `explain()` tells why every decision was made. Block reuse, conflict copies and versioning exist elsewhere
(Syncthing); what is ours is embedding, a programmatic API, MCP for AI agents and transparency.

The family: **hromada** connects machines, **recpack** describes state compactly, **sync** agrees on changes.

## 1. Guarantee and principles

**The guarantee** (checked by the tests):

> A version that sync has **secured** is not lost through synchronisation, a conflict or a crash. It disappears only
> by an explicit retention policy (**pruned**), and that policy never removes the current version of a path.

States of a version:

| State | Meaning |
|---|---|
| `observed` | the scanner saw it |
| `committed` | hashed, written to the log, fsynced |
| `secured` | its bytes are durably in at least one more place: another replica that acknowledged materialising it (acks kept durably), or the trash |
| `materialized` | on this machine's disk |
| `pruned` | removed by the retention policy, with a record saying so |

Out of the guarantee, stated in the docs: intermediate saves the watcher never saw (three writes in 100 ms), and a
version the user deleted or overwrote locally before it was secured. Everything sync itself does (replace, delete for a
remote change, conflict) goes through the trash first. Later, opt-in: `keepLocalHistory` (reflink copies via
`copyFile(COPYFILE_FICLONE)` on btrfs/XFS/APFS); the option name is reserved in the API.

Principles:

1. **Fail safe.** When it is unclear what to do, the folder pauses with a reason. A resurrected file is acceptable; a
   lost one is not.
2. **Determinism.** The same set of versions gives the same state on every machine, whatever order they met in.
3. **Simple outside.** Three modes, one line of configuration, good defaults.
4. **Fast by construction.** Hash only what changed, send only missing chunks, reuse every local chunk, pull from many
   peers at once.
5. **Few dependencies.** `hromada` (peer) and `@hromada/recpack`; the rest is Node (`fs.watch`, `crypto`,
   `worker_threads`).
6. **The existing wire is sacred.** `pv-lan/1`, `pvm-*`, relay and recpack codecs do not change. New things are only
   added (`pvm-sync-*`) and get golden vectors.
7. **Honest limits in the docs.**

## 2. Architecture: three layers

1. **Engine** - pure logic, no network, no disk. Takes events, verifies signatures, compares versions, resolves
   conflicts, plans actions, recovers. `explain()` and `preview()` read from it. Tested on simulated replicas.
2. **File system adapter** - scanner, watcher, atomic replace, on-disk log, fsync, trash.
3. **Transport** - hromada (`pvm-sync-*`); in tests a simulated in-memory network.

## 3. Terms

| Term | Meaning |
|---|---|
| Folder | a shared set of files, `folderId` (128 bits) |
| Replica | the folder on one machine: `replicaId` (an ed25519 public key) |
| Epoch | one incarnation of a replica (random 128 bits); a restore or a clone starts a new one |
| Actor | `(replicaId, epoch)` - the key in version vectors |
| Principal | a device's `mainDevId`; slots are recognised by a slot attestation; names are for display only |
| Record | an immutable signed operation; `recordId = (replicaId, epoch, counter)` |
| Vector | `{actor: counter}`, the causal context of a version |
| Resolution | a conflict resolution; `resolutionId = hash(sorted parents)` |
| Chunk | a content-defined piece of a file (hromada `dropCut`, 16/64/256 KiB), addressed by SHA-256 |

## 4. Modes, access, revocation

**My mode** (public API, local policy):

| Mode | My changes | Others' changes |
|---|---|---|
| `both` | announced | applied |
| `send` | announced | ignored; `override` re-announces mine as newest |
| `receive` | kept as "local", not announced | applied; `revert` puts local ones in the trash and takes the network's |

**Two levels of access:**

- **Who may write is folder-wide.** The folder has an ACL made of signed records by the folder's **owners** (at first
  the creator; an owner can add owners). Every replica decides whose records count by the same ACL, so they converge.
- **Who may read from me, and my mode, are local.** Whom I serve data to, and `send`/`receive`, are my policy; the
  divergence there is deliberate and documented.

Public configuration stays one line: `with: { nas: "receive", laptop: "both", guest: { mode: "receive", until } }`. On an
owner it is published as the ACL; on any replica it also sets whom it serves. Internally: rights `read`, `write`
(records the member authored are accepted) and `relay` (records it forwards are accepted; each author is checked by
signature and must have `write`).

**Revocation and `until` for writing work by cutoff, not by clocks** (SPEC 5.2, reworked in 0.2). Revocation covers the
whole principal - every actor of it, including epochs nobody has seen yet, whose window starts empty. When a writer
learns of it, it publishes a signed `cutoff {actor, maxCounter}` with the highest counter of each such actor it had
accepted; the window of an actor is the **maximum** over those, raised further by causal closure (whatever an accepted
record was written on counts too - a resolve advances its author's vector entry so that this shows). So any change that
at least one honest replica accepted before the revocation survives everywhere, with everything it relied on; nothing
newer does. A revoked principal publishes no cutoffs. Cost (documented): offline changes of A that nobody saw before the revocation are not
taken; they stay on A's disk and can be taken if A is let back in. `until` for reading is checked on every
`pvm-sync-*` call and every chunk request by each side on its own clock. A guest keeps what it already copied.

**Invitations.** `share` sends `pvm-sync-offer`; the other side confirms with `accept`. Nothing is written to a disk
without its owner's consent; a folder syncs between two replicas only when each has a grant for the other.

**Principal.** The replica key (decided at 0.5). An invitation is bound to the mesh device it was made to, and the
rights go to the replica key that device proves in its hello (SPEC 6), so a grant names exactly one replica. This needs
no new record kind and no change to hromada. The earlier idea - `mainDevId` with a slot attestation signed by the main
key, `revoke(mainDevId)` switching off all 8 slots - would need a hromada wire addition and is not in v1; a device
removed from the mesh is cut off by hromada today. Duplicate device names in `with` give a warning and match neither.

## 5. Replica identity

- **Marker** `.hromada/folder`: `folderId`, `replicaId`, current epoch, and a fingerprint
  `sha256(mainDevId + realpath + st.dev + st.ino of the root)` (without `ino` when it is 0, as on FAT).
- **Fingerprint mismatch** (copied with a USB stick, a backup, another disk) -> new epoch, full scan.
- **Every start begins a new epoch** (changed in 0.2, replacing the persisted high-water mark). A vector entry says
  "I hold everything of this actor up to n"; a replica restored from an old backup, or one that crashed before a write
  was durable, would otherwise go on in the old epoch and claim records it never saw - the fuzz found exactly that loss.
  A new epoch per start makes such claims impossible by construction; the counter lives only within one run. Cost:
  vectors carry one entry per start of a replica that wrote to the path; the GC floor (0.3) folds old ones.
- **Epochs are chained** (SPEC 5.0): the first records of a new epoch are `close` links to the earlier epochs of the
  replica, as far as it holds them without a gap; nobody takes an epoch before the epochs it links. A link rejects
  nothing (a clone going on in an old epoch is a fork, handled without loss). The fuzz found two losses that this
  closes: an edit in a new epoch accepted without the copies its old epoch wrote, and a link past what the replica held,
  which hid its own new epoch from itself.
- **A record of our own actor at or past our counter** that we did not write (a live clone, a copy running elsewhere):
  the replica starts a new epoch before writing anything.
- **Rollback detection in `hello`** stays as a cheap extra: a peer that saw more of our actor than we hold tells us,
  and we start a new epoch.
- **Clone quarantine** when (a) in `hello` another machine claims our `replicaId`, or (b) any machine sees two different
  signed records with the same `recordId` - cryptographic proof even without the clones meeting. The witness stops
  taking new records of that actor, keeps both versions as a conflict and tells both clones; they pause, get new
  replica ids (the old actor is closed for good but stays in vectors as an ancestor), rescan.
- **Forks in the state** (SPEC 5.3): a vector cannot tell two branches of one actor apart, so **all** versions of a forked
  actor's epoch are never dominated through vectors (where the branches split cannot be told from what arrived) - only a resolve that names them settles them - and
  each gets a conflict copy, even when it wins. References in `resolve` are exact (`vref`: id + record hash).
- **Compaction keeps stubs**: a dropped record leaves its Merkle leaf hash, batch header, signature and proof, so a fork
  it took part in stays provable after its body is gone (the fuzz found a loss without this).

## 6. Log and versions

- **Record**: `{kind, replicaId, epoch, counter, ...}`, kinds `put`, `delete`, `resolve`, `prune`, `acl`, `cutoff`,
  `close`. Immutable; forwarded unchanged.
- **Local log** of a replica: its own and received records; `localLogSeq` is a position in it. **A peer's cursor** is
  `(generation, seq)` in *my* log; an unknown generation or a compacted seq means **snapshot + resync**.
- **On disk**: recpack-packed records in frames with a length and a checksum, plus a generation id; after a torn append
  the tail is cut back to the last whole frame. Snapshots: tmp -> fsync -> rename.
- **Signatures** (SPEC.md): records are grouped in batches (one record for an ordinary edit, many for a first scan). The
  author signs the RFC 9162 Merkle root of the batch with its ed25519 key, together with the domain
  `"hromada-sync/1"`, `meshId`, `folderId`, the actor and the counter range. Every live record keeps its inclusion
  proof (at most 8 hashes; batches hold at most 256 records), so after compaction any surviving record is verified on
  its own. Counters inside a batch are contiguous; duplicates or gaps reject the batch.
- **Completeness.** Counters are contiguous per actor, so a gap is visible and can be asked for elsewhere. A snapshot
  states its coverage per actor, compared with what other peers announce. A relay with the right to forward can
  **withhold** records but not forge them; in v1 that is an availability issue, not an integrity one, and SECURITY.md
  says so.
- **Comparison**: a newer remote vector -> apply; mine newer -> nothing; concurrent -> conflict.

## 7. Conflicts

1. **Same SHA, no conflict.** Vectors merge.
2. **The result depends only on the set of leaf versions**, not on the order they were merged in pairs. The winner is
   the maximum by a total order (`mtime`, then `replicaId`, then `epoch`); conflict copies are the set of losers.
3. **`resolve` record**: `{parents (canonically sorted), winner, copies, v: merge(...)}`; its `recordId` is the usual
   one, its `resolutionId = hash(sorted parents)`, so equal resolutions from different machines are recognised as equal
   even though their records differ. Kept in the log and replayed after a restart, never re-derived from mtimes.
4. **Conflict copy**: id `SHA256(folderId | path | losingVersionId)`, name
   `name.sync-conflict-<UTC mtime of the loser>-<6 hex of that id>.ext` - one copy per losing version, whatever the DAG.
5. **Order of application.** Wait for the copy to be saved before placing the winner **only** when this machine holds
   the losing version as its current file. For a third machine the copy is an ordinary path: it may have been deleted
   legally since, and if no peer has its chunks it shows as "unavailable" and blocks nothing.
6. Edit vs delete: the edit wins, the file comes back. File vs folder: the folder stays, the file becomes a conflict
   copy. Names differing only in case on a case-insensitive file system: a conflict, never an overwrite. A local edit
   in `receive` mode vs a remote version: the local one becomes a local-only conflict copy.

## 8. File system

- **Scanner**: if `size`, `mtime` and `ino` match, no hashing. Hashing in `worker_threads`; `stat` before and after
  reading, retried (bounded) if the file changed while hashed; a file still being written waits until size and mtime are
  stable twice. Full pass at start and hourly.
- **Watcher (adaptive, after benchmarks)**: macOS and Windows `fs.watch({recursive: true})`, events filtered by the
  ignore rules; Linux the recursive watch or our own walk that skips ignored trees, whichever measures better; on
  ENOSPC/EMFILE a pass every 60 s and advice on `fs.inotify.max_user_watches`. Debounce 1 s of quiet, at most 10 s.
- **Atomic replace with a journal**: (0) journal entry `{path, trashPath, partPath, expectedStat}` + fsync;
  (1) `rename(target -> .hromada-trash/...)`; (2) compare the stat of the moved file - if it changed, the user just
  edited it and it becomes a conflict copy; (3) `rename(.part -> target)`, set mtime and exec bit, fsync file and
  directory; on failure move the file back from the trash; if that fails too, mark the path "replace pending" (the
  scanner does not treat it as deleted) and raise an event; (4) update the index, clear the journal entry. After a
  restart each open entry is finished (if `.part` checks out by SHA) or rolled back. Path and `realpath` of the parent
  are checked before writing and again before the rename; `O_NOFOLLOW` where available; sync never creates or follows
  links.
- **Folders**: empty folders sync; a folder is removed last and only when empty; one with ignored or unknown content
  stays.
- **Ignore**: `.hromada-ignore` (a gitignore subset) syncs; machine-only rules in `.hromada/ignore.local`; built in:
  `.hromada/`, `.hromada-trash/`, `*.part`, `.DS_Store`, `Thumbs.db`, `desktop.ini`. A file that becomes ignored turns
  **unmanaged**: inactive, last vector kept, no delete record. When unignored its new version is
  `merge(old vector) + new counter`.
- **Chunk index**: `sha -> locations` over the folder **and the trash**; the trash is the chunk cache, no second copy.
- Names impossible on this OS get the status "cannot be created here", never a silent rename. EBUSY: retry later.

## 9. Network (additions only)

- `pvm-sync-hello`: version, `folderId`, `replicaId`, epoch, mode, cursors, the highest counter seen per actor, slot attestation. Checks
  access and `until`, catches clones and rollbacks.
- `pvm-sync-index`: a page of signed records after a cursor (recpack-packed), or a snapshot when the cursor is gone.
- `pvm-sync-blocks`: chunks by SHA, or a batch of small files; every chunk checked by SHA. Same transport as drop:
  hold/release, 16 MiB in flight.
- `pvm-sync-offer`: an invitation to a folder.
- Limits on page size, SHAs per request and path length. PROTOCOL notes and golden vectors for every message.
- Queue order: folders, small files, large files, deletes last (so moves still find their chunks in place). Many
  sources, least busy first, the next one on failure.

## 10. Safety stops

1. No marker (disk not mounted) -> the folder pauses.
2. More than 50 % and more than 100 files gone in one pass -> pause until confirmed.
3. Paths: `..`, absolute, drive letters, NUL, CON/NUL/COM1/LPT1, a trailing dot or space, over-long paths are refused.
4. SHA-256 of every chunk and of the whole file.
5. Write order: the index after the rename; the replace journal; atomic snapshots.
6. Disk full and limits (`minFreeBytes`, `maxTempBytes`) -> stop, then continue where it stopped.
7. One process per folder (a lock).
8. Access and `until` on every call; signatures on every record.

## 11. Security and threat model

- Transport: Noise XX, AES-256-GCM and signed credentials from the mesh.
- Records: signed Merkle batches with domain separation; a relay cannot forge another author's record.
- Access: `mainDevId` plus slot attestations; the folder ACL; cutoffs; `until`; `revoke` acts at once.
- Out of scope: a local process swapping directories during a write (Node has no `openat` for directories, and such a
  process can already write into the folder); the mitigation is partial and SECURITY.md says so.
- Honest limits: a guest keeps what it copied; a NAS in `receive` mode is **a replica with a trash, not a backup**
  (ransomware's encryption syncs too); with a badly wrong clock the "wrong" version may win, but both are kept; a relay
  can delay records but not forge them.

## 12. Retention and GC

- Trash: 30 days or `maxTrashBytes`; never the current version of a path; every removal recorded as `prune`.
- Delete records go when every member has durably acknowledged them; the fallback is 180 days.
- **GC floor**: the vector everyone had acknowledged at collection time goes into the snapshot. A replica coming back
  compares its files with it: a file whose vector the floor covers was deleted while it was away - it goes to the trash
  and does **not** come back; a file with an edit the network never saw stays (or becomes a conflict).
- The log compacts to a snapshot with inclusion proofs.

## 13. Speed and resources

- v1 target: **100 000 files per folder** with a measured memory budget; more only after measurements.
- Benchmark goals: an unchanged rescan in seconds; a save on one machine visible on another on a LAN in under 2 s; a
  1 GiB folder rename moves 0 bytes of file data (index records are recpack-packed).
- Disk limits: `minFreeBytes`, `maxTrashBytes`, `maxTempBytes`.
- **Measured at 0.6** (bench/scale.ts, 100 000 files of 1-4 KB, Windows, NTFS): first scan 183 s, the disk most of it;
  an unchanged full rescan 6-10 s (`lstat` of every file - a watcher is how a large folder is kept, the full scan is the
  periodic check); one edit reported by path 0.9 s; one record received 0.65 s and applied 0.9 s (under the 2 s goal);
  writing 100 000 files 275 s. **Memory budget: ~4.2 KB per file, ~420 MB for 100 000** (bench/heap.ts; ~40-100 MB for
  10 000-25 000). Left for 0.6.x: per pass, a few walks over every path (~0.5 s at 100 000) and `index.json` written
  whole (~0.4 s); then memory - one object per path instead of a record, a head and an entry each, records decoded
  lazily - toward 2-3 KB per file.

## 14. Transparency

- `explain(path)`: who changed it and when, why this version won, where the old one is, why a machine lags.
- `preview()`: a dry run - what will change and be deleted, how many bytes will travel.
- `status()`: `localChanges`, `pendingBlocks`, `conflicts`, `bytesReused`, `bytesTransferred`, `lastConvergedAt`,
  per-peer `indexLag`, quarantine state.
- Events: `file`, `conflict`, `paused`, `quarantine`, `error`, `offer`.

## 15. Integration

- Package `@hromada/sync`, repository `Olexan-art/sync`, Node 22.15+, ESM with types, Apache-2.0. Dependencies: peer
  `hromada@^5.6`, `@hromada/recpack`.
- hromada 5.6 (additions only): `mesh.on("member")`; slot attestations; `revoke(mainDevId)` covers slots; addresses
  for extra slots if 0.4 shows they are needed.
- API:
  ```js
  const docs = await syncFolder(mesh, { path, id, mode: "both", with: { nas: "receive", laptop: "both" } });
  docs.status(); docs.explain(path); docs.preview(); docs.rescan(); docs.pause(); docs.resume();
  docs.conflicts(); docs.trash.list(); docs.trash.restore(path); docs.revert(); docs.override();
  await docs.stop();
  ```
- CLI `hromada-sync`: `add`, `share`, `accept`, `run`, `status`, `explain`, `preview`, `conflicts`,
  `trash list|restore`, `pause|resume`, `revert`, `override`, `remove`. Same `~/.hromada`, `slot: "auto"`. Later
  `hromada sync` in the main package hands over to `hromada-sync`.
- MCP: `sync_status`, `sync_health`, `sync_explain`, `sync_preview`, `sync_conflicts`; `trash_restore`, `revert` and
  `override` only with the person's explicit confirmation.
- Docs: README (en, uk), SPEC, SECURITY, CHANGELOG, `examples/` with an AI prompt; the `/sync/` page on the docs site
  with GIFs of real runs.

## 16. Examples (also CI tests)

1. Two laptops, `both`.
2. A NAS replica, `receive`: a delete on the laptop lands in the NAS trash.
3. Publishing to two servers, `send`.
4. A conflict: both versions kept, exactly one copy, `explain` says why.
5. Renaming a 1 GiB folder: 0 bytes of file data.
6. Guest access with `until`.

## 17. Testing

- Unit and golden vectors: encoding, Merkle roots and proofs, batch signatures, vectors, resolve, copy names, messages.
- Simulation fuzz, 3-5 replicas, thousands of scenarios. Invariants: replicas converge; no secured version is lost
  before the policy prunes it; one copy per losing version; no endless exchange loops; every snapshot record verifies.
- Scenarios: every merge order of 3-4 parallel versions gives one state; a three-way DAG of two resolves; C arriving
  after the copy was deleted; forgery by a relay; a clone meeting directly and seen through a third machine; a rollback
  without a collision; `.hromada/` restored from an old backup; cutoff vs forwarding; a delete before `secured`;
  ignore and unignore; a snapshot after compaction; GC and a replica coming back.
- Faults on a real disk: disk full, EBUSY, a crash at every replace step, a torn log append, a missing disk, a mass
  delete.
- CI on 6 machines (Windows, macOS, Linux x Node 22/24). A benchmark for section 13.

## 18. Stages

| Version | What | Done when |
|---|---|---|
| **0.1** | **Engine core and format**: canonical encoding, RFC 9162 Merkle, signed batches, actors and epochs, vectors, a new epoch per start, records (`put`, `delete`, `resolve`, `prune`, `acl`, `cutoff`, `close`), conflict rules, clone and rollback detection, in-memory log and snapshot with proofs, an invariant checker. **The format freezes.** | invariants green in unit tests |
| **0.2** | **Simulation**: 3-5 replicas, simulated network, offline/online, forwarding, every scenario of section 17, fuzz | fuzz green and stable |
| **0.2.1** | **Hardening** (done): a copy never replaces what stands at its name, 16-hex copy ids, batch and pending limits, adversarial revocation tests, the revocation guarantee's edge written down | tests and fuzz green |
| **0.3** | **Real disk** (done): scanner, atomic replace with journal and fsync, trash, ignore, marker and fingerprint, chunk index, log frames, safety stops, fault injection | faults do not break the invariants |
| **0.4** | **hromada** (done): hello, index, chunks, poke over a real mesh; hromada 5.6 member event | example 06 over a real mesh |
| **0.5** | modes and rights, ACL, `until` and cutoffs, invitations, forwarding through a third machine, many sources | examples 02, 03, 06 |
| **0.6** | adaptive watcher, hashing worker, small-file batches, benchmark and memory budget | the 100 000-file goals |
| **0.7** | CLI, `explain`/`preview`, MCP with confirmations, disk limits, metrics, CI on 6 machines | all green, example 04 |
| **1.0** | docs, the `/sync/` page, GIFs; publishing **only on the owner's instruction** | - |

## 18a. What 0.3 delivered, and what it left

Delivered: `SyncFolder` - a scan with content-defined chunks (recpack's FastCDC), size+mtime+ctime+inode to skip
unchanged files and a full integrity pass on demand, stat before and after hashing; local changes recorded on the
version the disk held (every version of that content); atomic replace with a journal, fsync and recovery after a crash
at any step; `.hromada-trash` with retention; `.hromada-ignore` and `ignore.local`; the folder marker and a copy
detected by the root's inode; one process per folder; a pause on a mass delete or a mass modification; names this
platform cannot hold, case collisions and links skipped with a reason; the record log with torn-tail recovery and
compaction; tests with injected crashes, a full disk and files changing while read; a disk fuzz on three real folders.

Left for 0.3.x: the GC floor that folds old vector entries (vectors still grow by one entry per replica start that wrote
a path); `prune` records for trash retention (retention is local and silent today); names stored in NFD on a Linux
disk (the scan reads them as NFC and cannot reopen them); setting the recorded mtime on written files.

## 18b. What 0.4 delivered, and what it left

Delivered: `linkFolder(folder, mesh)` (SPEC 6) - a hello that binds a mesh device to the replica key it proves, the
index by per-actor coverage in pages, chunks fetched from the peers that hold them, a poke after a local change, a pull
from every member that appears (hromada 5.6 `mesh.onMembers`, polling on 5.5); reading limited to owners and principals
with read, write or owner; tests on real meshes in one process: two replicas editing, a member with no grant, a late
joiner, a replica coming back, a forged and a replayed hello, a revoked replica, the member event.

Left: slot attestation (the principal is still the replica key; a member removed from the mesh loses its connection,
which is what cuts it off today); the index re-sorts every record it holds on each page (fine at 0.4 sizes, made
incremental at 0.6); the per-device modes and the `syncFolder(mesh, ...)` API of section 15 (0.5, done: 18c).

## 18c. What 0.5 delivered, and what it left

Delivered: the modes `both`, `send`, `receive` on real folders (`setMode`, `override()`, `revert()`, a local edit
that meets the network's in `receive` mode moved aside as `name.local-<time>.ext`); invitations - `pvm-sync-offer`,
`onOffer` and `accept` on the invited side, `share()` and `with` on the owner, rights granted to the replica key that
proves itself from the device invited; `with` as whom a replica serves; `syncFolder(mesh, {path, id, mode, with})`;
examples 08 (a NAS in `receive`), 09 (publishing in `send` to two servers), 10 (a guest with `until`); every guard of
the invitations checked to fail its test when removed.

0.5.1 added `stateDir`: the state outside the folder (an app's data folder), the folder checked by path and identity.

Left: the principal stays the replica key (section 4); offers wait in memory (a restarted owner offers again to the
members `with` names); `until` for writing is enforced when an owner calls `expireGrants` (no timer yet); the status,
`explain` and CLI of sections 14-15 (0.7).

## 18d. What 0.6 delivered, and what it left

Delivered: large folders - a first scan linear in the folder (one state per recording pass, held prefixes and seen
counters kept as records arrive, all audit paths of a batch at once), the state updated in place for the next put or
delete of an actor (received or its own) and checked against the whole computation in every fuzz world, `apply` over
the paths where something differs, chunk places kept across passes, new files written 8 at a time, idle passes that
write nothing; `sync({ paths })`; a watcher (`watchFolder`, a link's `watch`) with a fallback when the system cannot
watch; memory shared where values repeat; the measurements of section 13.

Left: the per-pass walks and the whole `index.json` (section 13); memory toward 2-3 KB per file; the hashing worker of
section 8 (hashing is not where the time goes - the disk is).

## 19. Not in v1

Symlinks, ACLs and xattrs (only the exec bit travels); `fileId` and a `move` operation (field reserved); an untrusted
node storing encrypted data (first candidate for v2); real backup snapshots with immutable retention; selective sync;
phones; a tray GUI; encoding names that are impossible on an OS.

## 20. Open questions and risks

1. (closed in 0.5) Extra hromada slots: not needed - the principal is the replica key, bound to its device by the hello.
2. (closed in 0.5) `revoke` and slots: a revoke names one replica key; removing a member from the mesh cuts its connection.
3. The memory budget at 100 000 files - measured at 0.6; the index moves partly to disk if needed.
4. Unstable inodes on FAT/exFAT - an extra rescan, never data loss.
5. The cost of ed25519 and Merkle on a large first scan - measured at 0.6.
6. After partial resolutions a version can stand both at its path and in a copy (one resolution made the copy before a
   later one let it win). Nothing is lost and all replicas agree; the duplicate copy stays for the user to delete.
   Removing it automatically is unsafe (the copy may have been edited).
7. (closed in 0.2) Records delivered out of order: a record counts only when every lower counter of its actor is held
   (SPEC 5.0), so a resolve never counts without its copies and a gap waits instead of hiding a version.
