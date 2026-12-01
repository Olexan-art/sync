# @hromada/sync - format 1 (`enc: 1`)

Status: **draft**, frozen when 0.1 is released. After that a change means a new `enc` number; a reader of `enc: 1`
never guesses. Golden vectors in `test/` pin every rule below.

## 1. Primitives

| Type | Encoding |
|---|---|
| `uint` | unsigned LEB128, **minimal** (no redundant `0x80` groups; the last byte is not `0x00` unless the value is 0), at most 2^53 - 1 |
| `bytes` | `uint` length, then the bytes |
| `bytesN` | `bytes` whose length must be exactly N |
| `string` | `bytes` holding UTF-8 that is valid and already in Unicode **NFC**; anything else is rejected, never normalised on read |
| `list<T>` | `uint` count, then the items; each list field defines its order, and an item out of order or repeated is rejected |
| `ref` | a version reference: `bytes32 replicaId`, `bytes16 epoch`, `uint counter` (counter >= 1), written without length prefixes (48 raw bytes, then the counter) |
| `vref` | an exact record reference: a `ref` followed by the 32 raw bytes of the SHA-256 of the record's encoding (clones can share a `ref`, never a `vref`) |

## 2. Records

A record is a sequence of fields `uint tag, value`:

- tags strictly increase; a tag appears at most once;
- a field whose value is the zero value of its type (0, empty bytes, empty string, empty list) is **omitted** - it
  must not be written, and a reader rejects it written;
- an unknown tag is rejected (`enc: 1` is closed);
- each kind has required fields; a missing required field, or a field the kind does not use, is rejected;
- the encoding of a valid record is unique, so `encode(decode(b))` equals `b` byte for byte.

| Tag | Field | Type | Notes |
|---|---|---|---|
| 1 | `kind` | uint | 1 put, 2 delete, 3 resolve, 4 prune, 5 acl, 6 cutoff, 7 close |
| 2 | `replicaId` | bytes32 | the author's ed25519 public key |
| 3 | `epoch` | bytes16 | the author's epoch |
| 4 | `counter` | uint | >= 1, contiguous per actor |
| 5 | `path` | string | NFC, `/`-separated, relative, no empty, `.` or `..` segment, no NUL, at most 4096 bytes |
| 6 | `type` | uint | 1 file, 2 dir (3 link reserved, rejected in format 1) |
| 7 | `size` | uint | bytes |
| 8 | `mtime` | uint | milliseconds since 1970-01-01 UTC, at most 8 640 000 000 000 000 (the last moment a JavaScript `Date` shows) |
| 9 | `flags` | uint | bit 0: executable; other bits must be 0 |
| 10 | `sha256` | bytes32 | of the whole file |
| 11 | `chunks` | list<`uint len`, `bytes32 sha`> | in file order; lengths add up to `size`; each 1..262144 |
| 12 | `vector` | list<`ref`> | sorted by `replicaId` then `epoch` (bytewise); one entry per actor |
| 13 | `parents` | list<`vref`> | sorted bytewise by their encoding, no repeats; resolve: the heads it settles (at least 2); prune: the versions whose bytes were pruned |
| 14 | `winner` | vref | the origin version whose content wins |
| 15 | `copies` | list<`string path`, `vref of`> | sorted by path (UTF-8 bytes) |
| 16 | `subject` | bytes32 | a member's `mainDevId` (acl); an author's `replicaId` (cutoff); close: the `replicaId` of the epoch it continues, when not its own |
| 17 | `rights` | uint | bits: 1 read, 2 write, 4 relay, 8 owner; other bits must be 0 |
| 18 | `until` | uint | milliseconds since 1970-01-01 UTC, at most 8 640 000 000 000 000; see 5.2 for what reads it |
| 19 | `limit` | uint | cutoff: the highest counter accepted; close: how far the continued epoch is held |
| 20 | `subjectEpoch` | bytes16 | cutoff: the epoch the limit applies to; close: the epoch it continues |

Fields by kind (R required, O optional, - not allowed); `kind`, `replicaId`, `epoch`, `counter` are required in all. A
required `uint` field whose value is 0 is absent like any zero value (an absent `uint` reads as 0); a required field of
another type must be present and non-empty.

| Field | put | delete | resolve | prune | acl | cutoff | close |
|---|---|---|---|---|---|---|---|
| path | R | R | R | R | - | - | - |
| type | R | R | R | - | - | - | - |
| size | O (file) | - | O (file) | - | - | - | - |
| mtime | R | - | R | - | - | - | - |
| flags | O | - | O | - | - | - | - |
| sha256 | R (file) | - | R (file) | - | - | - | - |
| chunks | O (file, size > 0) | - | O (file, size > 0) | - | - | - | - |
| vector | R | R | R | - | R | - | - |
| parents | - | - | R | R | - | - | - |
| winner | - | - | R | - | - | - | - |
| copies | - | - | O | - | - | - | - |
| subject | - | - | - | - | R | R | O |
| rights | - | - | - | - | O | - | - |
| until | - | - | - | - | O | - | - |
| limit | - | - | - | - | - | R | O |
| subjectEpoch | - | - | - | - | - | R | R |

A `put` or `resolve` of a directory has no `size`, `flags`, `sha256` or `chunks`; of a file it has `sha256`, and
`chunks` exactly when `size > 0`. A `put`, `delete` or `acl` is a new version by its author, so its `vector` holds the
author's actor with the record's own `counter`. A `resolve` is a new version too: its `vector` is the merge of the parents'
vectors plus its author's entry (so whatever is built on a resolve shows it in its vector), and it carries the winner's
content so that it stands alone. `winner` and every copy's `of` name
**origin versions** - `put` records holding the content - not intermediate resolves; copy paths are unique (a copy
of the winner appears only for a fork version, 5.3). `resolutionId = SHA-256("hromada-sync/1 resolution" 0x00 || list<vref> parents)`.

**Limits.** A batch is at most 64 MiB of records in all, checked before any record is decoded. A replica keeps at most
4096 records of an actor past what it holds of that actor without a gap; further ones are asked for again later. An encoded record is at most 16 MiB; lists hold at most `chunks` 1 048 576, `vector` 65 536, `parents`
4096, `copies` 4096 items. A reader checks the size before parsing anything.

**prune** records that the bytes of the listed versions (`parents`) were removed from the trash by the retention
policy; it changes no path and no head. It exists so that `explain()` can tell where a version went; its use belongs
to stage 0.3.

## 3. Merkle tree (RFC 9162, section 2.1)

For records `d[0..n)` (their encodings), with `SHA-256` as `H`:

- `MTH({}) = H()` (never used: a batch has at least one record)
- `MTH({d0}) = H(0x00 || d0)`
- `MTH(D[n]) = H(0x01 || MTH(D[0:k]) || MTH(D[k:n]))`, `k` the largest power of two smaller than `n`

Inclusion proofs are the audit paths of RFC 9162 2.1.3.1 and are verified by the algorithm of 2.1.3.2. A proof is
`{batchId, leafIndex, leafCount, path: list<bytes32>}`. An audit path alone does not pin the tree size (a path in the left subtree of 3 leaves also fits 4): `leafCount` and `firstCounter` always come from the signed header, never from the proof.

## 4. Batches

Records of one actor are signed in batches of 1 to 256 records with contiguous counters, in counter order.

Batch header (fields as in section 2, its own tag space, all required):

| Tag | Field | Type |
|---|---|---|
| 1 | `enc` | uint, = 1 |
| 2 | `meshId` | bytes (1..64) |
| 3 | `folderId` | bytes16 |
| 4 | `replicaId` | bytes32 |
| 5 | `epoch` | bytes16 |
| 6 | `firstCounter` | uint, >= 1 |
| 7 | `leafCount` | uint, 1..256 |
| 8 | `root` | bytes32 |

- `batchId = SHA-256(header)`.
- Signature: ed25519 by `replicaId` over `"hromada-sync/1 batch" 0x00 || header`. ed25519 is deterministic, so the same
  batch always has the same signature.
- A batch is valid when the signature verifies, every record decodes, has the header's `replicaId` and `epoch`, record
  `i` has counter `firstCounter + i`, and the Merkle root of the records equals `root`.
- A record kept alone (after compaction) is valid with its batch header, the signature and its inclusion proof.
- Two valid records with the same `(replicaId, epoch, counter)` and different encodings prove a clone (PLAN.md 5).
- **Stub**: what compaction keeps of a dropped record - `{leaf, proof}` with `leaf = H(0x00 || record)`. It is valid
  with the header and signature when `leaf` verifies at `leafIndex` (RFC 9162 2.1.3.2 from the leaf hash). It proves the
  author signed exactly that record under `(replicaId, epoch, firstCounter + leafIndex)`, so two different leaves for
  one id prove a fork even after the bodies are gone. Fork evidence compares leaf hashes, of records and stubs alike.

## 5. Meaning (rules every replica applies the same way)

The state of a folder is a **pure function of the set of valid records** a replica holds: the order they arrived in
never matters. A replica recomputes it from the set; it never keeps a result that another arrival order would not give.

### 5.0 Contiguity

A record counts only when every lower counter of its actor `(replicaId, epoch)` is held, as a record or as a stub
(section 4). A gap leaves the later records waiting, whatever order they arrived in; so a `resolve` never counts without
the copies its author wrote before it, and an edit never counts without the history it was made on.

**Epochs are chained.** Every start of a replica begins a new epoch, and the first records of an epoch are `close`
links: "this epoch continues epoch `subjectEpoch` (of `subject`, default the same replica) as held up to `limit`". A
record counts only when every epoch its epoch links to is held up to the link's limit (and, in turn, its own links). A
`close` rejects nothing: a clone that goes on in a linked epoch is handled as a fork (5.3). A replica links only as far
as the old epoch **counts** for it (held without a gap, with its own chain complete), and not at all when nothing of
it counts: a link further than that would hide its own new epoch from itself.

### 5.1 Vectors

`a` dominates `b` when every actor's counter in `a` is >= the one in `b` and they differ. Equal vectors are the same
causal point. Otherwise they are concurrent. `merge(a, b)` takes the larger counter of every actor.

### 5.2 Policy: who may write

Inputs: the folder's genesis owner (a principal, given with the folder) and a `principalOf(replicaId)` mapping
(verified device bindings; a replica without one is its own principal).

- **Owners are the genesis owner's alone to manage.** The subject of an `acl` by the genesis owner with the owner bit
  is an owner; when the current genesis `acl` versions of that subject (heads: those no other dominates) lack the owner
  bit, it is **demoted**. Other owners' `acl` records about an owner, or carrying the owner bit, do not count. So owners
  cannot revoke each other and the rules below have no cycle.
- **Writers**: owners, plus the subject of every accepted `acl` that **ever** granted write. Write rights only grow;
  they are taken away by revocation.
- **Revoked**: a principal (not the genesis owner) with a current accepted `acl` - a head among its versions - without
  write. Revocation covers **every actor** of the principal, including ones nobody had seen yet.
- **Window of an actor of a revoked or demoted principal**: its records count up to a limit, the maximum of (a) the
  limits of accepted `cutoff` records for it by writers other than its own principal, and (b) every counter of it an
  accepted record's `vector` holds (causal closure). For a revoked principal the window bounds all its records; for a
  demoted one only its `acl` records. A writer that learns of a revocation or demotion publishes a `cutoff` with the
  highest counter of each such actor it had accepted; a revoked principal publishes none.
- A record is **accepted** when: `close` - always; `acl` - its author is or was an owner (within its window once
  demoted or revoked) and, unless it is the genesis owner, the record is about a non-owner and carries no owner bit;
  anything else - its author's principal is a writer and, if revoked, the record is within its window.
- **The guarantee's edge.** A revoked device cannot widen its own window (its own cutoffs never count, and every epoch
  of it is revoked), and a cutoff signed by a non-writer counts for nothing. A writer that is still trusted **can** vouch
  for a revoked device's records with a high cutoff: it could as well write the same content itself, so no revocation
  rule can stop it; revoke that writer too. A replica that has not yet received a revocation accepts the revoked
  device's records until it does, then drops them: the state follows the set of records, not their arrival.
- **Fixed point.** The accepted `acl` records and every window limit only grow from one round to the next, so the
  iteration always ends; implementations iterate until nothing changes.
- **`until` is never read here**: the state is a pure function of the records and never looks at a clock. `until`
  works in two places outside it: for **reading**, each side checks it on every `pvm-sync-*` call and chunk request
  against its own clock (the transport); for **writing**, an owner replica, on its own clock, revokes every grant whose
  `until` has passed with an ordinary signed revocation (`acl` without write plus cutoffs), which then counts
  everywhere the same.

### 5.3 Heads of a path

The accepted `put`, `delete` and `resolve` records of a path form its versions. A version named among the `parents`
of an accepted `resolve` is **settled** - its fate (winner or copy) is recorded there - and is never a head, even when
vectors cannot show it (a fork version). The **heads** are the other versions that no other
unsettled version dominates; versions with equal vectors are all heads.

**Forks.** When an actor has two different valid records under one `(replicaId, epoch, counter)` (a clone), its fork
point is the smallest such counter. **All** its `put`, `delete` and `resolve` records are **fork versions** (the first diverging
record of a branch may never have reached anyone, so the real split cannot be told from what arrived): a vector cannot
tell the branches apart, so no vector dominates them; a fork version stops being a head only when it is settled. One head, or several with the same content (type, size, flags,
sha256), is a settled path. Otherwise the path is **in conflict**.

Two more rules decide the heads, both found by the fuzz on real folders:

- **A resolve is superseded by a version that knew all its parents.** What a resolve knew is the merge of its parents'
  vectors (its author's own entry only makes building on it visible). A version whose knowledge (its vector; for a
  resolve, its parents' merge) strictly passes that, and which is not itself behind the resolve, supersedes it:
  resolving those parents is deterministic, so whoever saw them saw this outcome, whichever replica recorded it.
  Resolutions of the same parents (one `resolutionId`) never supersede each other.
- **A resolve that only re-asserts a replaced winner takes no part.** When another head, with other content, saw the
  resolve's winner origin, the resolve is dropped from the heads: its losers already have their copies, and its
  content was replaced knowingly.
- Both rules read vectors, so neither applies where a forked actor is involved (the resolve, its parents, the
  winner's origin or an entry of their vectors): a fork's entries cannot tell its branches apart.
- If these rules would leave a path with no head, the heads by vectors alone are used.

### 5.4 Conflicts

Every head has an **origin**: itself for a `put` or `delete`, its `winner` for a `resolve`. Heads are ordered by:
rank (directory 3, file 2, deleted 1), then `mtime`, then the origin's `replicaId`, `epoch` (bytewise), `counter` and
hash, then the SHA-256 of the head record's encoding; the largest wins. So an edit beats a delete, a directory beats a file, and
the outcome depends only on the set of heads. `mtime` comes from the author's clock: a machine with a wrong clock can
make its version the winner, but never makes the other version disappear - it becomes the copy.

Every losing head whose content is a file **and differs from the winner's** becomes a **conflict copy** of its origin,
and so does every fork version with file content, the winner included (one copy per origin):

- `copyId = SHA-256("hromada-sync/1 copy" 0x00 || folderId || string path || vref origin)`;
- the copy's path is the original's directory plus `<stem>.sync-conflict-<YYYYMMDD-HHMMSS>-<first 16 hex of
  copyId><ext>` (64 bits: a collision between two copies of one path is not a practical concern), where the time is the origin's `mtime` in UTC and `<ext>` is the last `.`-suffix of the name (none for
  names without one or starting with their only dot);
- the name is at most **255 UTF-8 bytes** (what file systems take): an `<ext>` over 32 bytes is dropped, then the stem
  is shortened a code point at a time from its end and normalised to NFC again; if directory plus name would pass 4096
  bytes, the copy goes to the top of the folder (no directory);
- until some replica records it, the copy is a **virtual** head of that path with an empty vector, so any real record
  there (the resolver's `put` of the copy, a later edit or delete) supersedes it.

A writer that sees a conflict publishes a `put` for each copy and **then** a `resolve`. A copy never replaces what
already stands at its name: if that name holds other content (another file, an edited copy), the writer uses the next
free name, `<id>-2`, `<id>-3`... (a rare extra copy, never a loss) (parents: the heads; winner: the
winning origin; the winner's content; `vector`: the merge of the heads plus its own entry). The order matters: a cutoff or a close keeps a
prefix of an author's records, so a resolve that counts always comes with the copies it relies on. Equal resolutions from different writers carry the same content, so
they settle as one (5.3).

## 6. Over a hromada mesh

Replicas talk over a [hromada](https://github.com/Olexan-art/hromada) mesh: hromada authenticates every member device
and encrypts every connection; sync adds five calls, served once per mesh and addressed to a folder by its id (32 hex).
Bodies are JSON; byte strings are base64. Everything else on the wire is hromada's and does not change.

**Hello** (`pvm-sync-hello`, `{folder, replica, sig}` -> `{replica, sig}`). Each side proves which replica of the
folder it runs: `sig` is the replica key's ed25519 signature of

    "hromada-sync/1 hello" 0x00 || utf8 meshId || 0x00 || folderId || replicaId || utf8 dev

where `dev` is the mesh device of the signer, as hromada authenticates it. The receiver checks the signature against
the device the call came from, so a hello cannot be forged by a member without the replica key and cannot be replayed
from another device. The answer is the same proof the other way. A device is bound to the replica it proved; every
other call checks that binding. The first hello from a device also makes the answering replica pull from it, after a
hello of its own (the caller binds the answerer only when it reads the answer, which may come after the pull starts):
whichever side looked first, the two meet.

**Index** (`pvm-sync-index`, `{folder, have, digest, full}` -> `{items, more, check}`). `have` maps an actor (`actorKey`) to the highest
counter the caller holds without a gap (records and stubs). The answer is the records and stubs past those counters,
each one log frame (records with their proofs), records in counter order so they count as they arrive (5.0); a page
holds at most 4 MiB of frames and `more` says another page follows.

Counters alone cannot show a clone's branch (5.0, forks) below what the caller holds, so the index also compares
**actor digests**: SHA-256 of `"hromada-sync/1 actor digest" 0x00` and then, for every counter 1..n, `"<counter>:"`, the
sorted hex leaf hashes held at that counter (records and stubs, every branch) joined by `,`, and `";"`. `digest` maps an
actor to the caller's digest over its `have` range. Where the server holds the actor as far, it compares its digest over
the same range and, if they differ, sends every record and stub of that actor; where it holds less (n' < n), `check`
gives `{n: n', d}`, its digest over 1..n', and a caller whose own digest there differs asks again with the actor in
`full` (every record and stub of it). A peer that sends neither field gets the plain cursor behaviour. Served only to a device bound to a replica that
may read: an owner, or a principal whose current `acl` heads all give read, write or owner and carry no `until` that
has passed by the server's clock (an expired guest is refused before any owner records the revocation). Records are signed by
their authors, so any replica serves everything it holds: a third machine forwards without being trusted.

**Chunk** (`pvm-sync-chunk`, `{folder, sha}` -> `{data}`, `data` null when absent). The content of one chunk by its
SHA-256, under the same rule as the index. The receiver checks the hash before it uses the bytes.

**Poke** (`pvm-sync-poke`, `{folder}` -> `{}`). "I recorded something": the callee pulls from the caller and applies.
Ignored from a device that may not read. A replica that pulls something new applies it and pokes its other peers, so a
change travels on to members its author never meets; it ends, since a pull that brings nothing pokes no one.

**Offer** (`pvm-sync-offer`, `{folder, owner, mode, rights, until?, label?, limits?}` -> `{}` | `{already: true}` |
`{refused}`; 0.5). An owner invites a device: `folder` and `owner` are what the device needs to join (32 and 64 hex),
`mode` the mode offered (`both`, `send`, `receive`), `rights` the bits it brings (`receive`: read; `both` and
`send`: read and write), `until` when they end (ms since 1970), `label` a name to show (200 characters at most);
0.6.4: `limits` `{maxFileBytes?, sig}` - the genesis owner's ed25519 signature (128 hex) over
`"hromada-sync/1 limits\0" || folderId || JSON {"maxFileBytes": n or 0}`; an offer whose limits do not verify against
`owner` is refused (`bad_request`), and joining checks them again. They apply on disk (a larger file is neither
recorded nor fetched), not in the engine. An
offer writes nothing: the receiving program is told and joins only if it accepts; a device that listens to no offers
answers `{refused: "no_listener"}` (an answer, not an error, so the owner can tell), and one that already runs a replica
of the folder answers `{already: true}` (the owner then says hello to it at once). The owner keeps the offer for a week,
bound to the device the mesh authenticated. When a replica proves itself from that device - a hello either way - and
may not read yet, the owner grants **that replica's key** the rights offered (an ordinary signed `acl` record, 5.2),
once; the offer is then used up. A replica from any other device gets nothing from it. The principal stays the replica
key: no new record kind and no change to hromada.

**Whom a replica serves** (0.5, local policy). A link may be given `with`: member names or device ids, each with a mode
and an optional `until`. On an owner every member named there is offered the folder. On any replica, with `with` set,
the index, chunks and pokes are answered only for the members named there and for the folder's owners, on top of the
folder's own rule above; without it, for everyone the folder allows. A name two members share matches neither (use the
device id). This is deliberately local: two replicas may serve different sets, and a change still travels through any
replica that serves both sides.

A link pulls from every member it has not met yet when the member list changes (hromada 5.6 `mesh.onMembers`, or by
polling on older versions; a member not met yet is tried again after 0.5 s, then twice as long each time, up to the poll interval), and on
`syncNow()`: scan, pull from every member, apply, poke the peers if anything was
recorded.
