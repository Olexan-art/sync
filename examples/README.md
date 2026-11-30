# sync examples

Each `.mjs` file is a whole program of about 30 lines. Every "machine" runs in one process and "meeting" means
handing over signed records (01-04 in memory, 05 on two real folders, 06 and 08-10 over a real hromada mesh, 07 all three libraries with a crawler). Run one from the repository (after `npm ci && npm run build`):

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
| [07-jsonld-site-sync.mjs](07-jsonld-site-sync.mjs) | Crawl a site's JSON-LD from its sitemap, pack it with recpack, keep it on a second machine; day 2 only a small diff travels and a lost price is reported. With no argument it runs a local demo shop of 500 pages; `node examples/07-jsonld-site-sync.mjs https://your.site/sitemap.xml --limit 500` reads a live site (4 requests at a time). The demo shop's pages repeat a lot, so its ratio is higher than most live sites'. |
| [08-nas-receive.mjs](08-nas-receive.mjs) | A NAS invited by the laptop (`with`, `onOffer`, `accept`): it takes every change in `receive` mode with reading rights only, keeps its own files, and a delete lands in its trash |
| [09-publish-send.mjs](09-publish-send.mjs) | A site published to two servers: the publisher in `send` mode, the servers in `receive`; a hotfix made on a server steps aside as a local copy when the next version comes |
| [10-guest-until.mjs](10-guest-until.mjs) | A guest invited with `until`: it reads until then, gets nothing new after, and keeps what it copied |

The examples are run by the test suite on every change (`test/examples.test.ts`), so they keep working.

## Use it with Cursor / Claude Code / Codex

```text
Read https://raw.githubusercontent.com/Olexan-art/sync/main/README.md, PLAN.md and SPEC.md. @hromada/sync 0.5 keeps
real folders in step over a hromada mesh: syncFolder(mesh, {path, mode, with}) on the owner, onOffer + accept on the
invited machines, modes both/send/receive. Set it up for my machines, and tell me plainly what it cannot do yet.
```
