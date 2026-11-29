// The examples in examples/ are programs people copy: each runs to the end with the output it promises. They import the
// package by its name ("@hromada/sync"), so they run against the build in dist/ (npm run build first; CI does).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, ".."), built = existsSync(join(root, "dist", "index.js"));
const run = (file: string) => new Promise<string>((ok, fail) => execFile(process.execPath, [join(root, "examples", file)], { cwd: root, timeout: 60_000 }, (e, out, err) => (e ? fail(new Error(`${file}: ${e.message}\n${err}`)) : ok(out))));
const expect: Record<string, RegExp[]> = {
  "01-conflict-two-laptops.mjs": [/home: notes\.md, notes\.sync-conflict-\d{8}-\d{6}-[0-9a-f]{16}\.md/, /same state on both: true/, /conflicts left: 0/],
  "02-order-does-not-matter.mjs": [/6 arrival orders, 1 resulting folder state/, /copies: 2/],
  "03-revoke-a-laptop.mjs": [/laptop may write now: false/, /write refused: not_allowed/, /nas: report\.txt\n/],
  "04-restore-from-backup.mjs": [/versions kept: 2/, /pc and laptop agree: true/],
  "05-two-real-folders.mjs": [/pc has: notes\.md, photos, photos\/cat\.jpg/, /2 versions of notes\.md on each side/, /moved to its trash/, /same files on both: true/],
  "07-jsonld-site-sync.mjs": [/crawler: 500 pages, 500 with JSON-LD/, /repeats: .*Organization x1000/, /catalog\.rpk [\d.]+ KB \((?:[3-9]|\d{2,})x smaller than the JSON\)/, /laptop: catalog\.rpk arrived over the mesh, 500 pages, the same: true/, /day 2: 1 pages not reached, kept as on day 1/, /\(3 of 500 pages changed\)/, /laptop rebuilt day 2 exactly: true/, /alert: \/product\/42 lost its price in JSON-LD/],
  "08-nas-receive.mjs": [/nas: offered "Documents" by laptop, mode receive/, /nas has report\.txt: Q3 report/, /nas may write: false/, /laptop sees nas-notes\.txt: false/, /nas trash: report\.txt/],
  "09-publish-send.mjs": [/published v1 to: web1, web2/, /both serve v2: true/, /web1 kept its hotfix as index\.local-<time>\.html: <h1>v1 hotfix<\/h1>/, /publisher still has: <h1>v2<\/h1>/],
  "10-guest-until.mjs": [/guest: offered mode receive/, /guest has slides\.pdf: the slides/, /after until - guest has notes\.txt: false, still has slides\.pdf: true/],
  "06-over-the-mesh.mjs": [/pc has notes.md: written on the laptop/, /laptop sees the edit: edited on the pc/, /peers of the laptop: 1/],
};

for (const [file, res] of Object.entries(expect)) {
  test(`examples/${file} runs and prints what it promises`, { skip: built ? false : "npm run build first" }, async () => {
    const out = await run(file);
    for (const re of res) assert.match(out, re);
  });
}
