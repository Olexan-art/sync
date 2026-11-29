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
| type | R | R | - | - | - | - | - |
| size | O (file) | - | - | - | - | - | - |
| mtime | R | - | - | - | - | - | - |
| flags | O | - | - | - | - | - | - |
| sha256 | R (file) | - | - | - | - | - | - |
| chunks | O (file, size > 0) | - | - | - | - | - | - |
| vector | R | R | R | R | - | - | - |
| parents | - | - | R | - | - | - | - |
| winner | - | - | R | - | - | - | - |
| copies | - | - | O | - | - | - | - |
| subject | - | - | - | - | R | R | - |
| rights | - | - | - | - | O | - | - |
| until | - | - | - | - | O | - | - |
| limit | - | - | - | - | - | R | R |
| subjectEpoch | - | - | - | - | - | R | - |

A `put` of a directory has no `size`, `flags`, `sha256` or `chunks`; a `put` of a file has `sha256`, and `chunks`
exactly when `size > 0`. A `put` or `delete` is a new version by its author, so its `vector` holds the author's actor
with the record's own `counter`. A `resolve` does not advance anything: its `vector` is the merge of the parents'
vectors (checked by the engine, which knows them); `winner` is one of `parents`; every copy's `of` is a parent other
than the winner, and copy paths are unique. `resolutionId = SHA-256("hromada-sync/1 resolution" 0x00 || list<ref> parents)`.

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
