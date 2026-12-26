# Security

**Status: 0.7.** This file states the model the engine, the disk layer and the
transport enforce, and their limits.

## What the engine enforces

- **Every record is signed** by its author's ed25519 key, in batches whose RFC 9162 Merkle root is signed over
  `"hromada-sync/1 batch" 0x00 || header`, the header carrying the mesh id and the folder id: a batch from one folder or
  mesh is refused in another. Leaves and inner nodes are hashed with different prefixes.
- **A relay cannot forge** another author's record; it can only delay or withhold records (an availability issue, not
  an integrity one: what is withheld arrives from the author or another peer).
- **Canonical input only**: a reader refuses every non-canonical encoding instead of normalising it, and checks sizes
  before parsing (a record is at most 16 MiB, every list is bounded).
- **Access is folder-wide**: who may write is computed from signed `acl` records the same way on every machine. Owners
  are managed by the folder's first owner only. A revocation covers every epoch of the device; what honest machines
  had accepted before it stays, nothing after it counts.
- **Clones and restores** are detected from signed records alone (two different records under one id), and their
  versions are never hidden by a vector.

## What the disk layer enforces

- **Sync's own files are out of reach of records.** `.hromada/` (the replica key, the marker, the log),
  `.hromada-trash/` and `*.hromada.part` are never scanned and never written from a record, whatever any ignore rule
  says - a synced `.hromada-ignore` with `!/.hromada/` changes nothing, and a writer's record aimed at
  `.hromada/key` is refused on every replica, under any spelling: other letter case (NTFS, APFS) or a Windows 8.3
  short name (`HROMAD~1`), since the real path of every write is checked too.
- **No write leaves the folder.** Before a file is written, renamed or moved to the trash, the real path of its folder
  is checked to be inside the synced folder: a junction or link planted in a parent cannot redirect it. Links found by
  the scan are not followed.
- **Nothing is replaced without a way back.** The old file goes to the trash first, through a journal with fsync.
- **The trash is cleaned with care** (0.7): only files its list names, plain files under `.hromada-trash/` by their real
  path too, and only after two looks a day apart found them older than `trashKeepMs`.
- **The replica key** (`.hromada/key`) is written with 0600, and one with wider permissions is tightened when the folder
  opens. On Windows it has the permissions of its folder.
- **Rules cost bounded time** (0.7): a pattern in the synced `.hromada-ignore` cannot stop the others' programs.
- **What is ignored stays local.** A file that becomes ignored is forgotten by this replica, never deleted on others;
  nothing ignored here is written from a record.

## What the transport enforces

- Encryption and device identity come from [hromada](https://github.com/Olexan-art/hromada) (Noise XX, AES-256-GCM,
  signed credentials): only members of the mesh connect at all.
- A hello binds a mesh device to a replica only with that replica key's signature over the mesh, folder, replica and
  the device itself: a member cannot pass for another replica, nor replay another device's hello.
- The index and chunks are served only to a device bound to an owner or a replica granted read, write or owner; a
  revoked replica gets nothing written after the revoke reaches the replica it asks.
- Everything received is checked as before: record signatures and proofs by the engine, chunk hashes by the folder.
  A peer can withhold or delay, not forge.
- **Invitations** (0.5): an offer writes nothing on the invited device until its program accepts. Only an owner
  invites, and the rights go to the replica key that first proves itself (signed hello) from the very device the offer
  was made to, once, within a week; a replica on any other device, even one that knows the folder id and the owner,
  gets nothing. A member that is offered a folder learns its id, its owner and its label - nothing of its contents.
- **`stateDir`** (0.5.1): with the state outside the folder, a folder that is gone or replaced pauses (`root_changed`)
  rather than being taken as emptied; a state folder inside the synced folder is refused as a target of any record, so
  no replica can plant a key or a log there.
- **`with`** narrows whom a replica serves (the named members and the owners); it never widens what the folder allows.
- **Modes** are local: a `receive` replica announces none of its own changes (they stay on its disk), a `send` replica
  writes nothing of the others' to its disk; neither changes what the others accept, which the ACL decides.

## Not yet, by design of the stages

- The principal is the replica key (kept at 0.5: no change to the format or to hromada). A device removed from the
  mesh is cut off by hromada; a device's other replicas are separate principals.
- A local process that can already write into the folder (and could swap a directory between the check and the
  write) is outside the threat model, as PLAN.md says.
- A guest keeps whatever it already copied; nothing can delete it remotely.

## Reporting

Please report a vulnerability privately through GitHub's "Report a vulnerability" on this repository, not in a public
issue.
