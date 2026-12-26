# @hromada/sync

**Peer-to-peer folder sync as a Node.js library: no server, no cloud, no account - and no accepted version lost.**

[![npm](https://img.shields.io/npm/v/%40hromada%2Fsync)](https://www.npmjs.com/package/@hromada/sync)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](https://github.com/Olexan-art/sync/blob/main/LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522.15-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)
[![deps](https://img.shields.io/badge/dependencies-1%20(recpack)-brightgreen)](https://github.com/Olexan-art/sync/blob/main/package.json)

English · [Українська](https://github.com/Olexan-art/sync/blob/main/docs/README.uk.md) · [Docs and examples](https://hromada.pages.dev/sync/)

<img alt="Two laptops edit the same file offline; when they meet both keep the same winner and the other version as a copy" src="https://raw.githubusercontent.com/Olexan-art/sync/main/docs/demo.gif">

The third library of the family: [hromada](https://github.com/Olexan-art/hromada) connects your machines,
[recpack](https://github.com/Olexan-art/recpack) packs data compactly, **sync** keeps folders the same. It is meant to
be **a library**: a few lines put a synced folder into your own Node
service, and `explain()` (stage 0.7) will say why every decision was made.

## Start

Two machines in one program, to try it: the laptop shares a folder, the NAS keeps a copy. On real machines each runs its
own half, and the invite goes from one to the other as text.

```sh
npm install @hromada/sync hromada
```

```js
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createMesh, joinMesh } from "hromada/mesh";
import { accept, onOffer, syncFolder } from "@hromada/sync";

const home = mkdtempSync("sync-demo-"); // on real machines: your own paths
for (const d of ["laptop", "nas"]) mkdirSync(`${home}/${d}`);

// the mesh: the laptop makes it, the NAS joins with an invite
const laptop = await createMesh({ dir: `${home}/laptop-mesh`, name: "laptop" });
const nas = await joinMesh(laptop.createInvite(), { dir: `${home}/nas-mesh`, name: "nas" });

// on the NAS: take the invitation from the laptop
let copy;
onOffer(nas, async (offer) => {
  if (offer.fromName === "laptop") copy = await accept(nas, offer, { path: `${home}/nas` });
});

// on the laptop: share the folder - "receive" is a copy, reading only; "both" would sync both ways
writeFileSync(`${home}/laptop/notes.md`, "hello");
const docs = await syncFolder(laptop, { path: `${home}/laptop`, with: { nas: "receive" }, watch: true });

while (!existsSync(`${home}/nas/notes.md`)) await new Promise((r) => setTimeout(r, 100));
console.log("the NAS has notes.md");
await docs.close();
await copy.close();
await laptop.stop();
await nas.stop();
```

## Status

Version 0.7: real folders kept in step between the members of a hromada mesh, with the modes `both`, `send` and
`receive`, invitations, guests with `until`, a watcher and folders of 100 000 files. A CLI, `status` and `explain`
come next
([PLAN.md](https://github.com/Olexan-art/sync/blob/main/PLAN.md)); before 1.0 the API may change.

## New in 0.7

- **Large files come many times faster over a far link**: 20 MB over a 100 ms round trip in 1.9 s (it was 33 s).
- **A small edit does not wait for a large file** on its way (0.5 s, it was 31.6 s in the same measurement).
- **After a break a large file goes on** from what has come, checked chunk by chunk, after a restart too.
- **The trash is cleaned after 30 days** (`trashKeepMs`).
- **No line of `.hromada-ignore` can stop the program**, and the replica key is readable by its user only.

It works with 0.6.x replicas both ways. Everything in [CHANGELOG.md](https://github.com/Olexan-art/sync/blob/main/CHANGELOG.md).

## What the engine guarantees

- **Order does not matter.** The state of a folder is a pure function of the set of records a machine holds: every
  replica with the same records sees the same folder, whatever order they arrived in.
- **No accepted version is lost** (a replaced or deleted file stays in the trash for 30 days). Two edits at once keep both - the winner at the path, the other as
  `name.sync-conflict-<time>-<id>.ext`, the same name on every machine. An edit beats a delete; a folder beats a file.
- **Signed and checked.** Every record is signed by its author (ed25519) in batches whose RFC 9162 Merkle root is
  signed together with the mesh and folder ids; a relay can delay records but not forge them.
- **Access is folder-wide.** Who may write is decided the same way everywhere; revoking a device keeps everything an
  honest machine had already accepted and refuses everything after.
- **Safe against restores and clones.** Every start of a replica is a new epoch, chained to the one before; a machine
  restored from an old backup, or a VM clone running the same identity, cannot hide anyone's version.

## How it was tested

- 200 tests: format golden vectors (Certificate Transparency Merkle roots, the RFC 8032 ed25519 vector), canonical
  encoding, every record rule, conflicts, access, epochs, snapshots, the examples.
- **A simulation fuzz**: worlds of 3-5 replicas taking random edits, deletes, partial out-of-order delivery, restarts
  from snapshots, restores from old backups, VM clones and revocations; then the network heals and every world must
  converge with no accepted version lost. **5 000 worlds of 120-200 steps run clean**; on the way there the fuzz found
  15 real ways to lose data, each fixed and written into [SPEC.md](https://github.com/Olexan-art/sync/blob/main/SPEC.md).
- **Real folders** (0.3): a crash injected at every step of a file replace, a full disk, files changing while read,
  links, reserved names, case collisions, a torn log, a copied folder; and **a disk fuzz** - three real folders taking
  random edits, deletes, syncs, exchanges and restarts converge with every written content kept (200 worlds clean).
- **Over a real mesh** (0.4): two replicas editing, a member with no grant, a late joiner, a forged and a replayed
  hello, a revoked replica - each security test checked to fail when its guard is removed.
- **Modes and invitations** (0.5): `receive` and `send` on real folders, `override` and `revert`; an offer nobody
  accepted, a device that knows the folder id but was not invited, a guest past `until`, `with` limiting whom a
  replica serves - each guard checked the same way.
- **Large files** (0.7): random worlds of edits on both sides, broken transfers, restarts and damaged parts end the
  same with nothing written lost (440 worlds clean); runs against the published 0.6.6 in both directions.
- **Large folders** (0.6): `bench/scale.ts` and `bench/heap.ts` measure them; the state updated in place is checked
  against computing it whole in every fuzz world (`SYNC_CHECK_STATE`).

| 100 000 files (1-4 KB, Windows, NTFS) | |
|---|---|
| first scan and record | 183 s (the disk: 170 s of it) |
| an unchanged full rescan | 6-10 s (`lstat` of every file) |
| one edit reported by path (a watcher) | 0.9 s |
| one record received, then applied | 0.65 s + 0.9 s |
| writing all 100 000 files on a second machine | 275 s |
| memory | ~4.2 KB per file (~420 MB for 100 000) |

```sh
npm ci && npm run build && npm test             # 200 tests: unit, disk with injected faults, mesh, 120 engine worlds, 6 disk worlds
FUZZ_RUNS=2000 FUZZ_STEPS=200 npm test          # more
```

## Examples you can run

[examples/](https://github.com/Olexan-art/sync/tree/main/examples): ten whole programs of about 30 lines, run by the tests on every change.

| File | What it shows |
|---|---|
| [01-conflict-two-laptops.mjs](https://github.com/Olexan-art/sync/blob/main/examples/01-conflict-two-laptops.mjs) | Two offline edits of one file: the same winner and one copy on both machines |
| [02-order-does-not-matter.mjs](https://github.com/Olexan-art/sync/blob/main/examples/02-order-does-not-matter.mjs) | Three machines' changes in all 6 arrival orders: one resulting state |
| [03-revoke-a-laptop.mjs](https://github.com/Olexan-art/sync/blob/main/examples/03-revoke-a-laptop.mjs) | A lost laptop revoked: what it wrote before stays, its stolen key cannot write |
| [04-restore-from-backup.mjs](https://github.com/Olexan-art/sync/blob/main/examples/04-restore-from-backup.mjs) | A machine restored from an old backup edits offline: no version is overwritten |
| [05-two-real-folders.mjs](https://github.com/Olexan-art/sync/blob/main/examples/05-two-real-folders.mjs) | Two real folders: files and folders arrive, an edit on both keeps both, a delete goes to the trash |
| [06-over-the-mesh.mjs](https://github.com/Olexan-art/sync/blob/main/examples/06-over-the-mesh.mjs) | Two members of a hromada mesh: a file and its edit travel over the encrypted connections |
| [07-jsonld-site-sync.mjs](https://github.com/Olexan-art/sync/blob/main/examples/07-jsonld-site-sync.mjs) | All three libraries: crawl a site's JSON-LD from its sitemap (WordPress, Shopify, anything), pack it with recpack, keep it on a second machine; day 2 only a small diff travels and a lost price is reported |
| [08-nas-receive.mjs](https://github.com/Olexan-art/sync/blob/main/examples/08-nas-receive.mjs) | A NAS invited by the laptop: it takes every change in `receive` mode with reading rights only, keeps its own files, and a delete lands in its trash |
| [09-publish-send.mjs](https://github.com/Olexan-art/sync/blob/main/examples/09-publish-send.mjs) | A site published to two servers: the publisher in `send` mode, the servers in `receive`; a hotfix on a server steps aside as a local copy when the next version comes |
| [10-guest-until.mjs](https://github.com/Olexan-art/sync/blob/main/examples/10-guest-until.mjs) | A guest invited with `until`: it reads until then, gets nothing new after, and keeps what it copied |

The engine alone, without a disk or a network - two machines and the records they exchange:

```js
import { createHash, randomBytes } from "node:crypto";
import { hex, Replica, replicaKey, RIGHTS } from "@hromada/sync";

const homeKey = replicaKey(), workKey = replicaKey();
const folder = { meshId: randomBytes(32), folderId: randomBytes(16), owner: hex(homeKey.replicaId) };
const home = new Replica({ ...folder, key: homeKey });
const work = new Replica({ ...folder, key: workKey });
home.grant(work.principal, RIGHTS.read | RIGHTS.write);

const bytes = Buffer.from("hello"), sha = createHash("sha256").update(bytes).digest();
home.write("notes.md", { type: "file", size: bytes.length, mtime: Date.now(), sha256: sha, chunks: [{ len: bytes.length, sha }] });
home.flush();                                   // signed batches to send
work.receiveRecords(home.records());            // verified and merged, in any order
console.log([...work.view().keys()]);           // [ "notes.md" ], the same on every machine
```

## Documents

- [PLAN.md](https://github.com/Olexan-art/sync/blob/main/PLAN.md) - what v1 will do: three folder modes (`both`, `send`, `receive`), `.hromada-trash`, a watcher,
  CLI, MCP tools, `explain()`; the guarantees and the stages.
- [SPEC.md](https://github.com/Olexan-art/sync/blob/main/SPEC.md) - format 1: canonical encoding, records, Merkle batches, stubs, and the rules every replica applies.
- [SECURITY.md](https://github.com/Olexan-art/sync/blob/main/SECURITY.md) - the threat model so far. [CHANGELOG.md](https://github.com/Olexan-art/sync/blob/main/CHANGELOG.md).

Node.js 22.15+, one dependency, [@hromada/recpack](https://github.com/Olexan-art/recpack) (ed25519 and SHA-256 come
from `node:crypto`). Apache-2.0.
