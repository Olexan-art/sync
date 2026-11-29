# @hromada/sync

**Peer-to-peer folder sync as a Node.js library: no server, no cloud, no account - and no accepted version lost.**

[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/Olexan-art/sync/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.15-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)
[![npm](https://img.shields.io/npm/v/@hromada/sync)](https://www.npmjs.com/package/@hromada/sync)
[![status](https://img.shields.io/badge/status-0.4%20over%20the%20mesh-orange)](PLAN.md)

English · [Українська](README.uk.md) · [Docs and examples](https://hromada.pages.dev/sync/)

> **Status: 0.4 - real folders over a hromada mesh.** The engine decides, on every machine alike, what a folder
> contains, who may change it and how conflicts end; `SyncFolder` keeps a real folder in step with it - scan, atomic
> replace with a journal, trash, ignore rules, safety stops; `linkFolder` carries it between the members of a
> [hromada](https://github.com/Olexan-art/hromada) mesh. Folder modes, invitations and the CLI come next
> ([PLAN.md](PLAN.md)). On npm: `npm install @hromada/sync` (before 1.0 the API may change).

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

- 87 tests: format golden vectors (Certificate Transparency Merkle roots, the RFC 8032 ed25519 vector), canonical
  encoding, every record rule, conflicts, access, epochs, snapshots, the examples.
- **A simulation fuzz**: worlds of 3-5 replicas taking random edits, deletes, partial out-of-order delivery, restarts
  from snapshots, restores from old backups, VM clones and revocations; then the network heals and every world must
  converge with no accepted version lost. **5 000 worlds of 120-200 steps run clean**; on the way there the fuzz found
  15 real ways to lose data, each fixed and written into [SPEC.md](SPEC.md).
- **Real folders** (0.3): a crash injected at every step of a file replace, a full disk, files changing while read,
  links, reserved names, case collisions, a torn log, a copied folder; and **a disk fuzz** - three real folders taking
  random edits, deletes, syncs, exchanges and restarts converge with every written content kept (200 worlds clean).
- **Over a real mesh** (0.4): two replicas editing, a member with no grant, a late joiner, a forged and a replayed
  hello, a revoked replica - each security test checked to fail when its guard is removed.

```sh
npm ci && npm run build && npm test             # 87 tests: unit, disk with injected faults, mesh, 120 engine worlds, 6 disk worlds
FUZZ_RUNS=2000 FUZZ_STEPS=200 npm test          # more
```

## Examples you can run

[examples/](examples/): seven whole programs of about 30 lines, run by the tests on every change.

| File | What it shows |
|---|---|
| [01-conflict-two-laptops.mjs](examples/01-conflict-two-laptops.mjs) | Two offline edits of one file: the same winner and one copy on both machines |
| [02-order-does-not-matter.mjs](examples/02-order-does-not-matter.mjs) | Three machines' changes in all 6 arrival orders: one resulting state |
| [03-revoke-a-laptop.mjs](examples/03-revoke-a-laptop.mjs) | A lost laptop revoked: what it wrote before stays, its stolen key cannot write |
| [04-restore-from-backup.mjs](examples/04-restore-from-backup.mjs) | A machine restored from an old backup edits offline: no version is overwritten |
| [05-two-real-folders.mjs](examples/05-two-real-folders.mjs) | Two real folders: files and folders arrive, an edit on both keeps both, a delete goes to the trash |
| [06-over-the-mesh.mjs](examples/06-over-the-mesh.mjs) | Two members of a hromada mesh: a file and its edit travel over the encrypted connections |
| [07-jsonld-site-sync.mjs](examples/07-jsonld-site-sync.mjs) | All three libraries: crawl a site's JSON-LD from its sitemap (WordPress, Shopify, anything), pack it with recpack, keep it on a second machine; day 2 only a small diff travels and a lost price is reported |

```js
import { Replica, replicaKey, RIGHTS } from "@hromada/sync";
const home = new Replica({ meshId, folderId, owner, key: replicaKey() });
home.write("notes.md", { type: "file", size, mtime, sha256, chunks });
home.flush();                                   // signed batches to send
work.receiveRecords(home.records());            // verified and merged, in any order
work.view();                                    // Map path -> entry, the same on every machine
```

Over a mesh, a real folder on each machine:

```js
import { joinMesh } from "hromada/mesh";
import { SyncFolder, linkFolder } from "@hromada/sync";
const mesh = await joinMesh(invite, { name: "pc" });
const docs = await SyncFolder.join("/home/me/docs", { meshId: new TextEncoder().encode(mesh.id), folderId, owner });
const link = linkFolder(docs, mesh, { every: 5000 }); // pulls from members as they come, syncs every 5 s
await link.syncNow();                                 // or right now
```

## Documents

- [PLAN.md](PLAN.md) - what v1 will do: three folder modes (`both`, `send`, `receive`), `.hromada-trash`, a watcher,
  CLI, MCP tools, `explain()`; the guarantees and the stages.
- [SPEC.md](SPEC.md) - format 1: canonical encoding, records, Merkle batches, stubs, and the rules every replica applies.
- [SECURITY.md](SECURITY.md) - the threat model so far. [CHANGELOG.md](CHANGELOG.md).

Node.js 22.15+, no dependencies (ed25519 and SHA-256 from `node:crypto`). Apache-2.0.
