// Packs the package as npm would publish it, installs the tarball into an empty project and imports it there.
// Fails if a file that package.json points to (main, types, exports) is missing from the tarball, or if the
// installed package does not load. Run after `npm run build`; CI and the publish workflow run it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const npm = (args, cwd) => execFileSync("npm", args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
const fail = (msg) => {
  console.error(`pack-check: ${msg}`);
  process.exit(1);
};

const pkg = JSON.parse(npm(["pkg", "get", "main", "types", "exports", "name", "--json"], root));
const tmp = mkdtempSync(join(tmpdir(), "hsync-pack-"));
try {
  const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmp], root));
  const inside = new Set(packed.files.map((f) => f.path));
  const wanted = new Set([pkg.main, pkg.types]);
  const walk = (v) => (typeof v === "string" ? wanted.add(v) : v && Object.values(v).forEach(walk));
  walk(pkg.exports);
  const missing = [...wanted].map((p) => p.replace(/^\.\//, "")).filter((p) => !inside.has(p));
  if (missing.length) fail(`the tarball lacks ${missing.join(", ")} (was the package built?)`);

  const app = join(tmp, "app");
  execFileSync(process.execPath, ["-e", `require("node:fs").mkdirSync(${JSON.stringify(app)})`]);
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "pack-check", private: true, type: "module" }));
  npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", join(tmp, packed.filename)], app);
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `const m = await import(${JSON.stringify(pkg.name)}); console.log(Object.keys(m).sort().join(","));`],
    { cwd: app, encoding: "utf8" },
  ).trim();
  for (const name of ["SyncFolder", "Replica", "SyncLink", "linkFolder"]) {
    if (!out.split(",").includes(name)) fail(`the installed package does not export ${name} (exports: ${out})`);
  }
  console.log(`pack-check: ${packed.filename}, ${packed.files.length} files, imports fine (${out})`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
