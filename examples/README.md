# sync examples

Each `.mjs` file is a whole program of about 30 lines. The engine runs in memory, so every "machine" is a `Replica` in
one process and "meeting" means handing over signed records. Run one from the repository (after `npm ci && npm run build`):

```sh
node examples/01-conflict-two-laptops.mjs
```

| File | What it shows |
|---|---|
| [01-conflict-two-laptops.mjs](01-conflict-two-laptops.mjs) | Two offline edits of one file: the same winner and one copy on both machines |
| [02-order-does-not-matter.mjs](02-order-does-not-matter.mjs) | Three machines' changes in all 6 arrival orders: one resulting state |
| [03-revoke-a-laptop.mjs](03-revoke-a-laptop.mjs) | A lost laptop revoked: what it wrote before stays, its stolen key cannot write |
| [04-restore-from-backup.mjs](04-restore-from-backup.mjs) | A machine restored from an old backup edits offline: no version is overwritten |

The examples are run by the test suite on every change (`test/examples.test.ts`), so they keep working.

## Use it with Cursor / Claude Code / Codex

```text
Read https://raw.githubusercontent.com/Olexan-art/sync/main/README.md, PLAN.md and SPEC.md. @hromada/sync 0.2 is an
engine preview (in memory, no disk or network yet): use Replica, write/remove, flush/records/receiveRecords and view()
to model my folders' sync, and tell me plainly what it cannot do yet.
```
