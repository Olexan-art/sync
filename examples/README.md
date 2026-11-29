# sync examples

Each `.mjs` file is a whole program of about 30 lines. Every "machine" runs in one process and "meeting" means
handing over signed records (01-04 in memory, 05 on two real folders, 06 over a real hromada mesh). Run one from the repository (after `npm ci && npm run build`):

```sh
node examples/01-conflict-two-laptops.mjs
```

| File | What it shows |
|---|---|
| [01-conflict-two-laptops.mjs](01-conflict-two-laptops.mjs) | Two offline edits of one file: the same winner and one copy on both machines |
| [02-order-does-not-matter.mjs](02-order-does-not-matter.mjs) | Three machines' changes in all 6 arrival orders: one resulting state |
| [03-revoke-a-laptop.mjs](03-revoke-a-laptop.mjs) | A lost laptop revoked: what it wrote before stays, its stolen key cannot write |
| [04-restore-from-backup.mjs](04-restore-from-backup.mjs) | A machine restored from an old backup edits offline: no version is overwritten |
| [05-two-real-folders.mjs](05-two-real-folders.mjs) | Two real folders: files and folders arrive, an edit on both keeps both, a delete goes to the trash |
| [06-over-the-mesh.mjs](06-over-the-mesh.mjs) | Two members of a hromada mesh: a file and its edit travel over the encrypted connections |

The examples are run by the test suite on every change (`test/examples.test.ts`), so they keep working.

## Use it with Cursor / Claude Code / Codex

```text
Read https://raw.githubusercontent.com/Olexan-art/sync/main/README.md, PLAN.md and SPEC.md. @hromada/sync 0.3 keeps
real folders in step (SyncFolder: create/join/open, sync, receive, localChunk) but has no network transport yet: wire
the exchange of records and chunks through my own code, and tell me plainly what it cannot do yet.
```
