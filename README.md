# @hromada/sync

**Peer-to-peer folder sync as a Node.js library: no server, no cloud, no account - and no accepted version lost.**

[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/Olexan-art/sync/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.15-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)
[![deps](https://img.shields.io/badge/dependencies-0-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)
[![status](https://img.shields.io/badge/status-0.2%20engine%20preview-orange)](PLAN.md)

English · [Українська](README.uk.md) · [Docs and examples](https://hromada.pages.dev/sync/)

> **Status: 0.2, an engine preview - not a folder sync you can run yet.** What is here is the core every later stage
> stands on: the signed log format and the engine that decides, on every machine alike, what a folder contains, who
> may change it and how conflicts end. It runs in memory. Real folders on disk (0.3) and transport over the
> [hromada](https://github.com/Olexan-art/hromada) mesh (0.4) come next; see [PLAN.md](PLAN.md). Not on npm yet.

<img alt="Two laptops edit the same file offline; when they meet both keep the same winner and the other version as a copy" src="https://raw.githubusercontent.com/Olexan-art/sync/main/docs/demo.gif">

The third library of the family: [hromada](https://github.com/Olexan-art/hromada) connects your machines,
[recpack](https://github.com/Olexan-art/recpack) packs data compactly, **sync** keeps folders the same. It is meant to
be **a library**: a few lines put a synced folder into your own Node
service, and `explain()` (stage 0.7) will say why every decision was made.

## What the engine guarantees

- **Order does not matter.** The state of a folder is a pure function of the set of records a machine holds: every
  replica with the same records sees the same folder, whatever order they arrived in.
- **No accepted version is lost** (until the trash's retention policy removes old ones, stage 0.3). Two edits at once keep both - the winner at the path, the other as
  `name.sync-conflict-<time>-<id>.ext`, the same name on every machine. An edit beats a delete; a folder beats a file.
- **Signed and checked.** Every record is signed by its author (ed25519) in batches whose RFC 9162 Merkle root is
  signed together with the mesh and folder ids; a relay can delay records but not forge them.
- **Access is folder-wide.** Who may write is decided the same way everywhere; revoking a device keeps everything an
  honest machine had already accepted and refuses everything after.
- **Safe against restores and clones.** Every start of a replica is a new epoch, chained to the one before; a machine
  restored from an old backup, or a VM clone running the same identity, cannot hide anyone's version.

## How it was tested

- 50 tests: format golden vectors (Certificate Transparency Merkle roots, the RFC 8032 ed25519 vector), canonical
  encoding, every record rule, conflicts, access, epochs, snapshots, the examples.
- **A simulation fuzz**: worlds of 3-5 replicas taking random edits, deletes, partial out-of-order delivery, restarts
  from snapshots, restores from old backups, VM clones and revocations; then the network heals and every world must
  converge with no accepted version lost. **5 000 worlds of 120-200 steps run clean**; on the way there the fuzz found
  15 real ways to lose data, each fixed and written into [SPEC.md](SPEC.md).

```sh
npm ci && npm run build && npm test             # 50 tests, including 120 fuzz worlds
FUZZ_RUNS=2000 FUZZ_STEPS=200 npm test          # more
```

## Examples you can run

[examples/](examples/): four whole programs of about 30 lines, run by the tests on every change.

| File | What it shows |
|---|---|
| [01-conflict-two-laptops.mjs](examples/01-conflict-two-laptops.mjs) | Two offline edits of one file: the same winner and one copy on both machines |
| [02-order-does-not-matter.mjs](examples/02-order-does-not-matter.mjs) | Three machines' changes in all 6 arrival orders: one resulting state |
| [03-revoke-a-laptop.mjs](examples/03-revoke-a-laptop.mjs) | A lost laptop revoked: what it wrote before stays, its stolen key cannot write |
| [04-restore-from-backup.mjs](examples/04-restore-from-backup.mjs) | A machine restored from an old backup edits offline: no version is overwritten |

```js
import { Replica, replicaKey, RIGHTS } from "@hromada/sync";
const home = new Replica({ meshId, folderId, owner, key: replicaKey() });
home.write("notes.md", { type: "file", size, mtime, sha256, chunks });
home.flush();                                   // signed batches to send
work.receiveRecords(home.records());            // verified and merged, in any order
work.view();                                    // Map path -> entry, the same on every machine
```

## Documents

- [PLAN.md](PLAN.md) - what v1 will do: three folder modes (`both`, `send`, `receive`), `.hromada-trash`, a watcher,
  CLI, MCP tools, `explain()`; the guarantees and the stages.
- [SPEC.md](SPEC.md) - format 1: canonical encoding, records, Merkle batches, stubs, and the rules every replica applies.
- [SECURITY.md](SECURITY.md) - the threat model so far. [CHANGELOG.md](CHANGELOG.md).

Node.js 22.15+, no dependencies (ed25519 and SHA-256 from `node:crypto`). Apache-2.0.
