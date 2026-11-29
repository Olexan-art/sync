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
| 8 | `mtime` | uint | milliseconds since 1970-01-01 UTC |
| 9 | `flags` | uint | bit 0: executable; other bits must be 0 |
| 10 | `sha256` | bytes32 | of the whole file |
| 11 | `chunks` | list<`uint len`, `bytes32 sha`> | in file order; lengths add up to `size`; each 1..262144 |
| 12 | `vector` | list<`ref`> | sorted by `replicaId` then `epoch` (bytewise); one entry per actor |
| 13 | `parents` | list<`ref`> | sorted bytewise by their encoding; at least 2; no repeats |
| 14 | `winner` | ref | one of `parents` |
| 15 | `copies` | list<`string path`, `ref of`> | sorted by path (UTF-8 bytes) |
| 16 | `subject` | bytes32 | a member's `mainDevId` (acl) or an author's `replicaId` (cutoff) |
| 17 | `rights` | uint | bits: 1 read, 2 write, 4 relay, 8 owner; other bits must be 0 |
| 18 | `until` | uint | milliseconds since 1970-01-01 UTC |
| 19 | `limit` | uint | cutoff: the highest counter accepted; close: the final counter of the epoch |
| 20 | `subjectEpoch` | bytes16 | cutoff: the epoch the limit applies to |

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
| vector | R | R | R | R | R | - | - |
| parents | - | - | R | - | - | - | - |
| winner | - | - | R | - | - | - | - |
| copies | - | - | O | - | - | - | - |
| subject | - | - | - | - | R | R | - |
| rights | - | - | - | - | O | - | - |
| until | - | - | - | - | O | - | - |
| limit | - | - | - | - | - | R | R |
| subjectEpoch | - | - | - | - | - | R | - |

A `put` or `resolve` of a directory has no `size`, `flags`, `sha256` or `chunks`; of a file it has `sha256`, and
`chunks` exactly when `size > 0`. A `put`, `delete` or `acl` is a new version by its author, so its `vector` holds the
author's actor with the record's own `counter`. A `resolve` does not advance anything: its `vector` is the merge of the
parents' vectors, and it carries the winner's content so that it stands alone. `winner` and every copy's `of` name
**origin versions** - `put` records holding the content - not intermediate resolves; no copy is of the winner; copy
paths are unique. `resolutionId = SHA-256("hromada-sync/1 resolution" 0x00 || list<ref> parents)`.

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

## 5. Meaning (rules every replica applies the same way)

The state of a folder is a **pure function of the set of valid records** a replica holds: the order they arrived in
never matters. A replica recomputes it from the set; it never keeps a result that another arrival order would not give.

### 5.1 Vectors

`a` dominates `b` when every actor's counter in `a` is >= the one in `b` and they differ. Equal vectors are the same
causal point. Otherwise they are concurrent. `merge(a, b)` takes the larger counter of every actor.

### 5.2 Policy: who may write

Inputs: the folder's genesis owner (a principal, given with the folder) and a `principalOf(replicaId)` mapping
(verified device bindings; a replica without one is its own principal).

- **Owners**: the genesis owner, plus the subject of every accepted `acl` with the owner bit.
- **Writers**: owners, plus the subject of every accepted `acl` that **ever** granted write. Write rights only grow;
  they are taken away by cutoffs, never by a later `acl` alone.
- **Cutoff of an actor**: exists only if an owner published a `cutoff` for it; its limit is then the **maximum** of the
  limits of all accepted cutoffs for it by writers other than the actor's own principal. A writer that learns of an
  owner's cutoff publishes its own with the highest counter of that actor it had accepted, so every change some honest
  replica took survives everywhere, and nothing later does.
- **Close**: an actor's `close` ends its epoch at `limit`; with two closes (a clone), the smaller limit counts.
- A record is **accepted** when its author's principal is a writer (an owner, for `acl`), its counter is within the
  author's cutoff and close (if any), and - for `cutoff` and `acl` - the same holds for the author. `close` needs only
  that its author is the actor it closes. These rules refer to each other; a replica iterates them to a fixed point.

### 5.3 Heads of a path

The accepted `put`, `delete` and `resolve` records of a path form its versions. The **heads** are those no other version
dominates; versions with equal vectors are all heads. One head, or several with the same content (type, size, flags,
sha256), is a settled path. Otherwise the path is **in conflict**.

### 5.4 Conflicts

Every head has an **origin**: itself for a `put` or `delete`, its `winner` for a `resolve`. Heads are ordered by:
rank (directory 3, file 2, deleted 1), then `mtime`, then the origin's `replicaId`, `epoch` (bytewise) and `counter`,
then the SHA-256 of the record's encoding; the largest wins. So an edit beats a delete, a directory beats a file, and
the outcome depends only on the set of heads.

Every losing head whose content is a file becomes a **conflict copy** of its origin:

- `copyId = SHA-256("hromada-sync/1 copy" 0x00 || folderId || string path || ref origin)`;
- the copy's path is the original's directory plus `<stem>.sync-conflict-<YYYYMMDD-HHMMSS>-<first 6 hex of
  copyId><ext>`, where the time is the origin's `mtime` in UTC and `<ext>` is the last `.`-suffix of the name (none for
  names without one or starting with their only dot);
- until some replica records it, the copy is a **virtual** head of that path with an empty vector, so any real record
  there (the resolver's `put` of the copy, a later edit or delete) supersedes it.

A writer that sees a conflict publishes a `resolve` (parents: the heads; winner: the winning origin; the winner's content;
`vector`: the merge of the heads) together with a `put` for each copy. Equal resolutions from different writers have equal
vectors and content and settle as one.
