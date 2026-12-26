# Changelog

## 0.7.2 - 2026-12-27

- **A change made while a watcher starts or stops is not left behind on macOS.** There all watchers of a process share one
  stream of events, made anew each time one of them starts or stops, and a change made in the milliseconds before was
  never named: it waited for the next change or the next full scan. Now each start and stop is followed by one full scan
  of every watched folder, 2 s later (`watch: { settleMs }`; 0 switches it off). On Linux and Windows nothing changes.

## 0.7.1 - 2026-12-27

The code and the protocol are the same as in 0.7.0.

- npm shows the English README: the Ukrainian one is now `docs/README.uk.md`. npm puts every `README*` of the root into the
  package and had picked the wrong one. Links in the README work on npm too. A test holds both.

## 0.7.0 - 2026-12-26

Works with 0.6.x replicas both ways; the format and the stored files are the same. Measurements:
`bench/transfer.ts`, two replicas over a real mesh in one process with a delay put on every call.

**Large files**

- **Several chunks at once** instead of one per round trip: 20 MB over a 100 ms round trip in 1.9 s (it was 33 s). How
  many follows the line: more while answers come quickly, fewer when they do not, 32 at most.
- **A small edit no longer waits for a large file** (1 MB or more to fetch): it comes beside the passes, and a small edit
  made meanwhile arrived in 0.5 s (31.6 s). `sync()` and `syncNow()` still end when the large files are in place;
  `sync({ wait: false })` ends with the pass, and `finish(report)` waits for the rest.
- **After a break a large file goes on from what has come**, after a restart too. What the part holds is read and
  checked chunk by chunk first, and the SHA-256 of the whole file decides at the end. A file that changed meanwhile
  takes from the part what the two versions share. A link goes on by itself when a peer is there again.
- **A 0.6.x replica behind a 0.7 one gets large files too.** It asks for a file's bytes once, when it hears of the file, so
  a 0.7 replica tells it of a file only when the file is here, and has every chunk at hand while the file is being put
  in place. A 0.7 replica is told at once and asks again by itself (`again` in `pvm-sync-index`, which 0.6.x ignores).

**Data and safety**

- **The trash is cleaned**, as promised and never done: what is older than 30 days (`trashKeepMs`; `Infinity` keeps
  everything) is deleted by the passes and by a link between them, at the second look that finds it old, a day or more
  after the first. Only files the trash list names, still inside the trash with no link on the way; a clock set
  wrong for a while deletes nothing.
- **One line in `.hromada-ignore` could stop the program for good** (`*a*a*a*a*a*b` against a long name) - and the
  file is synced to everyone. Patterns mean exactly what they meant, and none takes long.
- **The replica key is readable by its user only** (0600, a state folder made by sync 0700); a key written by an earlier
  version is tightened when the folder opens. Windows is as before.
- **A file made at the very moment the network's version is put in its place** is never written over (the look and the
  rename were two steps).
- In `receive` mode a local edit steps aside only when the network's file is here, and a file whose bytes could not be
  had after that comes with a later pass (it did not).
- A chunk with wrong bytes from one peer is asked of the next one.
- Options given to two folders as one object are no longer shared between them (a link's `fetch` was).

**Docs**: the first example in the README runs as it stands, and the tests run it. recpack 1.14.0.

## 0.6.6 - 2026-12-17

What 0.6.5's review left, each with a test that fails on 0.6.5. Nothing on the wire or in the format changes.

- **A watched link starts with a whole pass** (`linkFolder(..., { watch })`): what changed while the program was closed
  makes no event, and waited for the next change near it.
- **A crash after files went to the trash keeps them as trash items**: the journal now carries what the trash list
  needs, and opening the folder lists them. They lay in `.hromada-trash` for good, unlisted and never pruned.
- **A lock left by an earlier boot no longer holds the folder**: after a restart another program can have the pid it
  names, and the folder said "locked" with nobody holding it. The boot is kept beside the lock (`lock.boot`); the lock
  stays a bare pid, as 0.6.5 and before read it.
- Example 07: a page not reached is not a page without JSON-LD (one retry; on day 2 it keeps day 1's record).

## 0.6.5 - 2026-12-17

Found by breaking things on purpose: each of these was reproduced first, and has a test that fails on 0.6.4. The
format, the engine's rules and the wire do not change; a replica works with 0.6.4 ones as before.

**Files that could be lost or replaced**

- **A file the scan has not seen is never written over.** One made while the chunks were on their way (or before a pass
  that does not scan, `paths: []`) was replaced by the network's version and not even kept in the trash; so was a file
  another name also opens (Windows: `LONGFI~1.TXT`). The path is left for the next scan, which keeps both versions.
- **Names in another Unicode form** (a zip made on macOS writes "й", "ї" or "é" as two characters): an edit reported by
  a watcher was taken for a delete, and the others' copies went to the trash. The folder's path stays NFC; the index
  keeps the name this disk really has, and every read, write and move uses it. Two files with one name in two forms:
  one is synced, the other reported.
- **A damaged or missing record log** made every file whose record was lost look deleted, and they went to the trash.
  Now every whole record is kept (not only those before the damage), the file as it was is put aside as
  `records.log.damaged`, and files without a record are recorded again. The next report says so once.
- **Folders that differ only in case**, on a disk that ignores case: the files of the second were written into the first
  and then recorded as its own. They are skipped, with the reason.
- **Windows took the executable bit from a script** when it was edited there, or by a `full` pass.
- Nothing is made outside the folder through a junction (empty folders were).

**Passes that stopped**

- **One file held by another program** (EBUSY, EPERM, EACCES) stopped the whole pass. It is left as the index has it and
  reported with `retry: true`; the rest is synced. A folder that cannot be listed, the same.
- **`.hromada-ignore` that cannot be read** counted as no rules: what it ignores was recorded and sent. The pass stops.
- **A watcher's batch whose pass failed was forgotten.** It is tried again, less and less often; so is a file that
  could not be read. A pass the folder paused (a mass change) still waits for an event or for the person.
- **`every` shorter than a pass** lined passes up without end, and `close()` waited for all of them.
- **`until` ends writing too**: an owner's pass now revokes a guest whose time is over (SPEC 5.2 asked the owner for it,
  and nothing called `expireGrants`). `SyncReport.expired` names them.
- A row of `**/` in an ignore rule took the matcher seconds per path.

**Faster** (10 000 files, Windows, NTFS): first scan 5.0 -> 2.3 s, an unchanged rescan 0.62 -> 0.26 s, `syncNow()` of a link
1.2 -> 0.26 s (its second half no longer scans). `mayRead`, asked for every chunk served, no longer goes over every
record. `compact()` lasts: the next pass used to append again all that it had left out.

## 0.6.4 - 2026-12-01

What an app with folders shared between people needs. Additions only: the format, the engine and the wire do not change.

- **`link.canWrite(dev)` and `link.canRead(dev)`**: may this member device write to (read) the folder now - its
  replica's rights, not revoked, no `until` passed; false for a device whose replica has not said hello yet. For what
  goes around sync (two editors joined live): an app checks every change it takes from a member.
  `link.replicaOf(dev)`, `replica.mayWrite(principal)`.
- **Limits the owner sets: `folder.setLimits({ maxFileBytes })`** (also `syncFolder({ limits })` for a new folder),
  signed with the genesis owner's replica key, kept in the folder's marker and carried by each invitation
  (`pvm-sync-offer` gets `limits`; joining checks the signature against the owner). A file larger than
  `maxFileBytes` is not recorded by a writer (`skipped`: "larger than this folder allows... kept here only") and is
  neither fetched nor written by a receiver - a member cannot fill the others' disks. Replicas before 0.6.4 do not know
  the limits: an app that relies on them lets only replicas from 0.6.4 on into such a folder. Set them before inviting.
  Such a file is not even read on a pass (no hashing of a large file every time), nor taken for a delete; `override()`
  keeps to the limit too; the signature is checked once, not per file.
- **`beforeApply(plan)`** (`FolderOptions`, also `syncFolder` and `accept`): asked before the network's changes are
  written here, with what the pass would do - files deleted (and their paths), files written and their bytes. False
  leaves them all unwritten this pass (`skipped`: "paused..."), asked again on the next one: a receiving app's own
  guard against a mass deletion from another device, or its quota. Asked only when a pass would write or delete
  something; ignored and held paths do not count.

## 0.6.3 - 2026-12-01

- **What was recorded while two replicas were apart goes at once when they meet again**: a link that meets a member
  pulls from it and now also tells it to pull (`pvm-sync-poke`). Before, a laptop that changed network recorded its new
  note while alone, met the desktop again and pulled - but the desktop, whose connection had only been replaced, never
  asked, and the note waited for the next full pass (up to a minute).

## 0.6.2 - 2026-11-30

- **`hold`** (`FolderOptions`, also in `syncFolder` and `accept`): `hold: (path) => boolean`, asked on every pass. A held
  path's local changes are not recorded and the network's versions are not written to it; both wait in place and go on
  at the first pass after its release (`skipped` says "held"). For an app that keeps one file in step another way for a
  while - two editors joined live - so that the file sync does not race it; when both sides end with the same bytes,
  no conflict copy is made. Nothing on the wire changes.

## 0.6.1 - 2026-11-30

- **A mass change confirmed for one pass**: `sync({ confirmMass: true })` (and `SyncLink.syncNow({ confirmMass })`)
  records a mass delete or change the person confirmed, for that pass only; the next one pauses again. Before, only
  `FolderOptions.confirmMass` existed, for the folder's whole life.
- **`trashBurstMs`** (`FolderOptions`, also in `syncFolder` and `accept`): an app where people type into synced files
  (a notes editor) can keep the trash from filling with every save of someone typing on another computer. A file the
  network replaces again within that long of the version already kept in the trash keeps only the version from before
  the burst; the in-between versions are not kept. **Off by default**: without it every replaced version is kept, as the
  guarantee says. The replace itself is unchanged (journal, the old version moved to the trash, the new one renamed in,
  fsync, the journal entry closed); only then is the in-between version removed from the trash, so a crash never leaves
  a replace half done.

## 0.6.0 - 2026-11-30

Large folders (PLAN.md 13). Additions only: the format and the wire do not change.

- **A first scan is linear.** Each recorded change used to make the whole folder state be computed again: 4 000 files
  took 145 s to record, 2.9 s now (bench/scale.ts, Windows). A recording pass computes the state once; how far each
  actor is held and the newest counter seen are kept as records arrive instead of found by walking every record; the
  accepted records of a path are looked up, not searched for. Receiving 4 000 records: 4.1 s -> 0.43 s.
- **Signing a batch** computes every record's audit path at once (O(n log n); the same paths as before, tested against
  the reference for every tree of 1 to 70 leaves).
- **Writing new files**: no journal entry for a file that replaces nothing (a crash leaves a `.part` that is written
  again next time), and one directory fsync per folder before the index names the files. Writing 4 000 files:
  24 s -> 13 s.
- **`sync({ paths })`**: look only at the paths a watcher or an editor names - and, for a folder, everything in it; the
  rest of the folder is taken as the index has it. The result for those paths is what a full scan gives: new folders on
  the way are added, a gone folder takes its subtree, a rename that only changes case is taken by the name the folder
  really holds. `.hromada-ignore` among the paths scans everything; `paths: []` only applies what came in. Paths are
  normalized (`\`, `./`, NFC); `..` and sync's own paths are refused. `normalizePath` is exported;
  `SyncLink.syncNow({ paths })` passes them on. A folder on the way that is gone, or is a file or a link now, is looked at itself. On a
  case-sensitive disk no folder is listed; elsewhere each folder once per pass.
- **A watcher**: `watchFolder(folder, o)`, or `linkFolder(folder, mesh, { watch: true })` - a change is synced (and
  sent to the peers) without asking. 1 s of quiet, at most 10 s; events on sync's own paths are dropped before the
  wait, so a pass's own writes never start another; an event without a name, or over 5 000 paths, is a full scan; a
  folder whose entry changed only because a file in it did is not walked again (`narrow`). When the system cannot
  watch - ENOSPC (Linux's `fs.inotify.max_user_watches`), EMFILE, at start or later when a new subfolder uses up the
  last watch - it says why and falls back to a full scan every 60 s.
- `SyncLink.syncNow({ paths })`: the second pass only applies what the pulls brought (`paths: []`), no second scan.
- **Idle passes write nothing**: `index.json` and `trash.json` only when they changed (an idle pass over 100 000 files
  used to rewrite tens of megabytes). A folder's entry refreshed only when its stat changed.
- **The state updated in place** when a record arrives: the next put or delete of an actor that touches only its own
  path changes that path's heads and entry, computed by the same functions as the whole state; everything else (an acl,
  a cutoff, a close, a resolve, a gap filled, a fork, a revoked or demoted principal in the vector, a conflict before or
  after) computes the state whole as before. `SYNC_CHECK_STATE=1` checks every in-place update against the whole
  computation; the fuzz runs with it on (800 worlds x 200 steps: 41 662 updates, no difference), and every condition
  was checked to matter - removed, the check fails - except one that another condition also covers.
- **Applying is proportional to what changed**: `apply` goes only over the paths where the state, the index or the disk
  differ (a state entry brought into the index is remembered with it); the map of where each chunk sits is kept across
  passes and told of every file written (a stale place is harmless - every chunk read is checked by its SHA-256). One
  record received and applied at 100 000 files: 3.4 s -> 0.9 s.
- **A pass's own puts and deletes** go into the state in place too, one after another, instead of computing it whole.
- **New files are written 8 at a time** (each has its own `.part`, none touches the journal or the trash): writing
  4 000 files 13 s -> 5 s.
- **Hashing** reads into a buffer sized to the file, not a zeroed MiB per file: a first scan of 20 000 files 22 s -> 10 s.
- **Memory**: replica ids, epochs, a batch's header and signature shared; a proof's path in one array; repeated hex ids
  and a one-chunk file's hash as one string; no rehash of every record on each persist. ~4.2 KB per file (bench/heap.ts).
- `SYNC_TIMING=1` prints how long each phase of a pass took. `bench/scale.ts` (100 000 files, see PLAN.md 13) and
  `bench/heap.ts`.
- Fixed on the way: an index entry whose vector a pass refreshed was not marked changed (since the idle-write change of
  this release; nothing was lost - the next edit's basis takes the accepted versions too).
- Watcher: `narrow` in one pass over the batch; a link's `watch.onError` wins over its `onError`; a full scan in the
  fallback never queues behind a slow one.

## 0.5.1 - 2026-11-30

- **`stateDir`**: a replica's own state (key, record log, index, journal, lock, marker) can live outside the synced
  folder - an app's data folder, another disk (`FolderOptions.stateDir`, also in `syncFolder` and `accept`). The
  trash and the files being received stay in the folder, so a rename never crosses disks.
- With the state elsewhere the marker is no longer on the folder's disk, so the folder is checked by its real path,
  device and inode, on opening and before every pass: a folder that is gone, or another folder at its path (an
  unmounted disk's empty mount point, a restore), pauses with `root_changed` instead of looking like every file was
  deleted. `confirmRoot: true` takes a moved folder at its new path (the same replica) or a replaced one (a copy, with a
  new replica identity).
- A state folder inside the synced folder is sync's own path there: never scanned, never announced, never written from
  a record. It is found by real paths (a link on the way, `/tmp` and `/private/tmp`, a Windows 8.3 name, NFD names on
  macOS), and `stateDir` naming the synced folder itself is refused (`bad_state_dir`). The case-sensitivity probe runs on the folder's own disk.
- `override()` and `revert()` check the folder first, like a pass: on a folder that is gone or replaced they pause
  instead of recording deletes or trashing another folder's files (the default layout had the same gap).
- Nothing changes without `stateDir`: the format, the wire and the default layout are as in 0.5.0.

## 0.5.0 - 2026-11-30

Modes, invitations and one call for a folder on a mesh (PLAN.md 4, 15). Additions only: the format, the records and the
four calls of 0.4 do not change; one call is added.

- **Modes** `both`, `send`, `receive` (`FolderOptions.mode`, `folder.mode`, `setMode`). `send`: its changes are
  announced, the others' never written to its disk; `override()` makes what its disk holds the newest version of every
  path. `receive`: the others' changes are applied, its own stay on its disk unannounced; a local edit that meets a
  change from the network is moved aside as `name.local-<time>.ext` before the network's version is written; `revert()`
  puts the local changes in the trash and takes the network's state.
- **Invitations** (`pvm-sync-offer`, SPEC 6). An owner offers a folder with `link.share(dev, {mode, until, label})` or
  by naming members in `with`; the invited program hears it with `onOffer(mesh, fn)` and joins with
  `accept(mesh, offer, {path})`. Nothing is written without that. The rights offered (`receive`: read; `both`/`send`:
  read and write; optional `until`) go to the replica key that first proves itself from the device invited, once,
  within a week.
- **`with`**: `{ nas: "receive", laptop: "both", guest: { mode: "receive", until } }`, by member name or device id. On
  an owner it invites; on any replica it is whom it serves (the members named and the owners).
- **`syncFolder(mesh, {path, id?, mode?, with?})`** opens the synced folder at `path` or creates a new one, and links
  it; with `id` it only opens, so a missing marker (an unmounted disk) is an error, never a new folder.
  `link.close()` stops the link and closes the folder. `SyncFolder.grant()` grants and writes the log in turn with the
  passes.
- Examples 08 (a NAS in `receive`), 09 (publishing in `send` to two servers), 10 (a guest with `until`); 12 new
  tests, each guard of the invitations checked to fail its test when removed.

## 0.4.3 - 2026-11-30

- **0.4.2 was published without its compiled code.** The tarball held the docs and examples but not `dist/`, so
  `import "@hromada/sync"` failed after `npm install`. The publish workflow ran `npm publish` on a fresh checkout, and
  the package had no `prepack` script to build it (0.4.1, published from a built folder, was complete). Now `prepack`
  builds before every pack and publish, and `scripts/pack-check.mjs` - run in CI and before publishing - packs the
  package, checks that every file `main`, `types` and `exports` point to is inside, installs the tarball into an
  empty project and imports it. No change to the code or the wire.

## 0.4.2 - 2026-11-30

Fixes from a review of the transport, each with a test that fails without it, and an example of all three libraries.

- **A clone's branch reached no one who already held the counters.** The index asked by counter alone, so a peer that
  held the original's records up to n never got the clone's records at the same counters. The index now compares actor
  digests over the same range (SPEC 6) and sends the whole actor where they differ.
- **A guest past its `until` was still served** until an owner recorded the revocation. Reading now also checks
  `until` by the serving replica's clock (`Replica.mayRead`).
- **A change did not travel on.** A replica that pulled something new kept it; now it applies it and pokes its other
  peers, so a change reaches members its author never meets. A poke, and the pull after a first hello, are acted on
  only for a replica that may read.
- `SyncFolder`: a sync, a compaction, a receive and a persist now run one at a time (a precaution: the transport syncs
  in the background while a program may call `sync()` itself, and a persist during a compaction would append to a log
  being replaced).
- Example 07: crawl the JSON-LD of a site from its sitemap (a local demo shop, or any live site), see which blocks
  repeat, pack the catalogue with recpack, keep it in step on a second machine over a hromada mesh; on day 2 only a
  small diff travels and the second machine reports a page that lost its price.
- Published from GitHub Actions with provenance (trusted publishing).

## 0.4.1 - 2026-11-29

- Published on npm as `@hromada/sync` (`npm install @hromada/sync`). The code is that of 0.4.0. Still a pre-1.0
  library: no CLI or watcher yet, and the API may change before 1.0.

## 0.4.0 - 2026-11-29

Replicas meet over a [hromada](https://github.com/Olexan-art/hromada) mesh.

- `linkFolder(folder, mesh, options)` and `SyncLink`: four calls over the mesh's encrypted connections (SPEC 6) - a
  hello that binds a mesh device to the replica key it proves (signed over mesh, folder, replica and device, so it
  cannot be forged or replayed from another device), the index paged by what the caller already holds, chunks from the
  peers that hold them, and a poke after a local change. `syncNow()` scans, pulls, applies and tells the peers.
- Only owners and replicas granted read, write or owner are served; a mesh member without a grant gets nothing.
- A member that appears is pulled from at once with hromada 5.6 (`mesh.onMembers`); with 5.5 the link polls. A
  replica that proves itself with a first hello is pulled from too, so two links meet whichever started first. A member
  that could not be met (its link not started, a connection replaced) is tried again after 0.5 s, 1 s, 2 s... up to
  `pollMs`.
- `Replica.coverage()`, `Policy.readers`, `SyncFolder.useFetch()`.
- `hromada` (>= 5.5) is an optional peer dependency: only the transport needs it.
- Example 06 runs two replicas over a real mesh; seven network tests, each security one and the member event checked
  to fail when their code is removed.

## 0.3.2 - 2026-11-29

- **Security: the reserved paths of 0.3.1 could be reached by another spelling.** On case-insensitive disks (NTFS,
  APFS) a record for `.HROMADA/key` opened `.hromada/key`; on NTFS with short names, `HROMAD~1/key` did too. Reserved
  names are now compared without case, and before every write the real path (realpath, which gives the long name of an
  8.3 alias) is checked not to lead into sync's own folders. Tests for both, the 8.3 one with real bytes so that only
  the guard can stop it.

## 0.3.1 - 2026-11-29

Fixes from a review of the disk layer, each with a test that fails without it.

- **Security: sync's own files were writable from a record.** A writer could send a `put` for `.hromada/key` or
  `.hromada/folder.json`, and a synced `.hromada-ignore` with `!/.hromada/` took the built-in rule back so the key
  would be scanned and sent out. Now `.hromada/`, `.hromada-trash/` and `*.hromada.part` are reserved
  unconditionally: never scanned, never written from a record.
- A file that becomes ignored is forgotten here instead of being deleted on every other replica; nothing ignored here is
  written from a record.
- Writes check that the real path of their folder is inside the synced folder (no junction or link leads out).
- A folder replacing a file and a file replacing an emptied folder are applied (the old one goes to the trash first);
  deletes are applied before creations; the trash takes a flat name when a file of an earlier item blocks a folder.
- A root given with a trailing separator works (the journal's relative paths used to lose a character).
- Windows: renames retry briefly on EPERM, EBUSY and EACCES (an antivirus or the indexer holding a file); temporary
  names cannot collide within one millisecond.
- Chunk lookup by SHA-256 through a map built once per pass, not a walk over every file for every chunk.

## 0.3.0 - 2026-11-29

Real folders on disk. Still no network: replicas exchange records and chunks through the caller's code (stage 0.4
brings the hromada transport). Not on npm.

- **`SyncFolder`**: `create`, `join`, `open`, `sync({ full })`, `receive`, `localChunk`, `compact`, `pruneTrash`, `close`.
  - Scan: content-defined chunks with FastCDC from `@hromada/recpack` (16/64/256 KiB), unchanged files skipped by size,
    mtime, ctime and inode, stat checked before and after hashing (a file being written waits), a full integrity pass on
    demand.
  - Local changes are recorded on the version the disk held - every version of that content - so an incoming version
    is never silently superseded by an edit made before it arrived.
  - Apply: files built from chunks next to the target, checked by SHA-256, the old file moved to `.hromada-trash`
    first, then renamed in place; a journal with fsync finishes or rolls back after a crash at any step.
  - Safety: the folder's marker (no marker, no run), a copied folder becomes a new replica, one process per folder, a
    pause on a mass delete or a mass modification, links never followed, names this platform cannot hold and case
    collisions skipped with a reason, a torn record log cut back.
- **Engine fixes the disk fuzz found**: a resolve is superseded by a version that knew all its parents; a resolve that
  only re-asserts a replaced winner takes no part (SPEC 5.3); neither rule reads a forked actor's vectors (the engine
  fuzz found a loss when one did). `write`/`remove` take a `basis`.
- Tests: 68, among them crashes injected between replace steps, a full disk, files changing while read; a disk fuzz on
  three real folders (200 worlds clean) and the engine fuzz (3 000 more worlds clean).

## 0.2.1 - 2026-11-29

Hardening of the engine before the disk layer. Format 1 is still a draft; this changes it where noted.

- **Fixed: a conflict copy could lose a version.** When a copy's name already held other content, the copy was not
  written at all while the resolve still settled the losing version. Now the copy goes to the next free name
  (`<id>-2`, `<id>-3`...) and never replaces what stands there.
- Conflict copy ids are 16 hex digits (64 bits) instead of 6 (format change: copy names).
- Limits: a batch is at most 64 MiB of records, checked before decoding; a replica keeps at most 4096 records of an
  actor past its contiguous prefix.
- Adversarial tests for revocation: a revoked device cannot widen its own window under its own key or a new epoch; a
  cutoff by a non-writer counts for nothing; and the documented edge - a still-trusted writer can vouch for a revoked
  device's records (SPEC 5.2).
- Wording: "no accepted version lost", not "no version lost"; mtime as a tie-breaker documented (a wrong clock can
  win, never erase).

## 0.2.0 - 2026-11-29

An engine preview: the format and the engine core, tested in simulation. No disk and no network yet; not on npm.

- **Format 1** ([SPEC.md](SPEC.md)): canonical binary records (`put`, `delete`, `resolve`, `prune`, `acl`, `cutoff`,
  `close`), RFC 9162 Merkle batches signed with ed25519 over a domain string with the mesh and folder ids, inclusion
  proofs, stubs that keep a compacted record provable. Limits on time, list and record sizes.
- **Engine**: the state of a folder as a pure function of the set of records - folder-wide access with owners managed
  by the first owner, revocation by cutoffs with causal closure, contiguity per actor, chained epochs (a new one at
  every start), fork versions for clones, deterministic conflict copies that fit a file system, resolve records,
  snapshots, invariants. `until` is applied by an owner replica on its own clock, never inside the state.
- **Tests**: 45, with golden vectors from Certificate Transparency and RFC 8032, four runnable examples, and a
  simulation fuzz - 5 000 worlds of 3-5 replicas with partial out-of-order delivery, restarts, restores from old
  backups, VM clones and revocations converge with no accepted version lost.
