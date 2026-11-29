# Security

**Status: 0.2, an engine preview.** There is no network code and no file system code yet, so there is nothing to
attack over a network today. This file states the model the engine already enforces, and its limits.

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

## Not yet, by design of the stages

- Transport encryption and device identity come from [hromada](https://github.com/Olexan-art/hromada) (Noise XX,
  AES-256-GCM, signed credentials) at stage 0.4; the binding of a replica key to a device is checked there.
- Path safety on a real disk (links, reserved names, a process swapping directories during a write) is stage 0.3; a
  local process that can already write into the folder is outside the threat model, as PLAN.md says.
- A guest keeps whatever it already copied; nothing can delete it remotely.

## Reporting

Please report a vulnerability privately through GitHub's "Report a vulnerability" on this repository, not in a public
issue.
