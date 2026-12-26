// 0.7: an ignore pattern is matched in bounded time and means exactly what it meant as a regular expression.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Ignore, globMatcher } from "../src/disk/ignore.js";
import { Rng } from "./sim.js";

/** What 0.6.6 matched with. */
function before(pattern: string, anchored: boolean): RegExp {
  const glob = pattern.replace(/(?:\*\*\/){2,}/g, "**/");
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i++;
        }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`);
}

test("0.7 ignore: patterns mean what they meant - 20 000 generated patterns against 0.6.6's, on names made to fit them", () => {
  const rng = new Rng(7);
  const pick = <T>(xs: readonly T[]) => xs[rng.int(xs.length)]!;
  const parts = ["a", "b", "ab", ".", "/", "*", "**", "**/", "/**/", "?", "***", "+", "(", ")", "[", "]", "{", "}", "|", "$", "^", "\\", "-", " ", "ї", "😀", "\u2028", "!"];
  const fill: Record<string, readonly string[]> = { "*": ["", "a", "ab", "b.", "aab", "\n"], "**": ["", "a/b", "a", "/", "b/a/", "\n"], "**/": ["", "a/", "a/b/", "/", "ab/"], "/**/": ["/", "/a/", "/b/a/"], "?": ["a", "b", ".", "\r"], "***": ["", "a/b", "ab"] };
  let yes = 0, no = 0;
  for (let n = 0; n < 20_000; n++) {
    const ps = Array.from({ length: 1 + rng.int(7) }, () => pick(parts));
    const pattern = ps.join("");
    const names = [ps.map((p) => pick(fill[p] ?? [p])).join(""), Array.from({ length: rng.int(9) }, () => pick(["a", "b", "/", ".", "ab", "\n", "ї"])).join("")];
    names.push(`b/${names[0]}`, `${names[0]}a`, `${names[0]}/a`);
    for (const anchored of [true, false]) {
      const old = before(pattern, anchored), now = globMatcher(pattern, anchored);
      for (const name of names) {
        const want = old.test(name);
        assert.equal(now(name), want, `${JSON.stringify(pattern)} ${anchored ? "anchored " : ""}on ${JSON.stringify(name)}`);
        want ? yes++ : no++;
      }
    }
  }
  assert.ok(yes > 20_000 && no > 20_000, `both answers are seen (${yes} / ${no})`);
});

test("0.7 ignore: no pattern takes long, whatever the name", () => {
  const long = "a".repeat(250);
  const deep = Array.from({ length: 60 }, () => "a".repeat(60)).join("/");
  const t0 = performance.now();
  for (const p of ["*a*a*a*a*a*b", `${"*a".repeat(60)}b`, `${"a*".repeat(120)}b`, "**a**a**a**a**a**b", "/**/a*/**/a*/**/a*/**/a*/**/b", "*?*?*?*?*?*?b", "a**a**b", `${"*a".repeat(60)}*c*b`]) {
    const ig = new Ignore(p);
    for (const name of [long, `${long}.txt`, `${deep}/`, `${long.replaceAll("aa", "ab")}x`, ...(p.includes("c") ? [`${long}b`] : [])]) assert.equal(ig.ignored(name, false), false, p);
  }
  const ms = performance.now() - t0;
  assert.ok(ms < 3000, `${ms.toFixed(0)} ms`); // one of these took 9 s, and the longer ones would not end
  assert.ok(new Ignore("*a*a*a*a*a*b").ignored(`${long}b`, false));
});
