// npm shows a README from the root of the package, any language it finds, and does not resolve links to other files.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
test("one README in the root, and its links work outside the repository", () => {
  assert.deepEqual(readdirSync(root).filter((f) => /^readme/i.test(f)), ["README.md"]);
  for (const f of ["README.md", "docs/README.uk.md"]) {
    const s = readFileSync(new URL(f, root), "utf8");
    for (const [, u] of s.matchAll(/(?:\]\(|src="|srcset="|href=")([^)"\s]+)/g)) {
      assert.match(u!, /^(https:\/\/|#)/, `${f}: ${u}`);
      const own = /^https:\/\/(?:github\.com\/Olexan-art\/sync\/(?:blob|tree)\/main|raw\.githubusercontent\.com\/Olexan-art\/sync\/main)\/([^#]+)/.exec(u!)?.[1];
      if (own) assert.ok(existsSync(new URL(own, root)), `${f}: ${own} is not here`);
    }
  }
});
