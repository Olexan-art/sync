# Security

**Status: 0.3 - real folders, no network code yet.** There is nothing to attack over a network today. This file
states the model the engine and the disk layer already enforce, and their limits.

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
- **What is ignored stays local.** A file that becomes ignored is forgotten by this replica, never deleted on others;
  nothing ignored here is written from a record.

## Not yet, by design of the stages

- Transport encryption and device identity come from [hromada](https://github.com/Olexan-art/hromada) (Noise XX,
  AES-256-GCM, signed credentials) at stage 0.4; the binding of a replica key to a device is checked there.
- A local process that can already write into the folder (and could swap a directory between the check and the
  write) is outside the threat model, as PLAN.md says.
- A guest keeps whatever it already copied; nothing can delete it remotely.

## Reporting

Please report a vulnerability privately through GitHub's "Report a vulnerability" on this repository, not in a public
issue.
