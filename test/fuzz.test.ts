// Stage 0.2: thousands of random steps on 3-5 simulated replicas. Each run is seeded; failures list their seeds and
// the first one's last steps. More runs: FUZZ_RUNS=2000 FUZZ_STEPS=200 FUZZ_SEED=20000 npm test.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { World } from "./sim.js";

const RUNS = Number(process.env.FUZZ_RUNS) || 120;
const STEPS = Number(process.env.FUZZ_STEPS) || 80;
const FIRST = Number(process.env.FUZZ_SEED) || 1;

test(`fuzz: ${RUNS} worlds x ${STEPS} steps converge without losing a version`, () => {
  let rounds = 0;
  const failed: string[] = [];
  let firstTail = "";
  for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
    const w = new World(seed, 3 + (seed % 3));
    try {
      for (let i = 0; i < STEPS; i++) w.step();
      rounds = Math.max(rounds, w.heal());
      const broken = w.verify();
      if (broken.length) throw new Error(broken.slice(0, 3).join("; "));
    } catch (e) {
      failed.push(`seed ${seed}: ${(e as Error).message.split("\n")[0]}`);
      if (!firstTail) firstTail = w.log.slice(-20).join("\n  ");
    }
  }
  assert.deepEqual(failed, [], `${failed.length} of ${RUNS} worlds failed; the first one's last steps:\n  ${firstTail}`);
  assert.ok(rounds <= 6, `healing took ${rounds} rounds`);
});
