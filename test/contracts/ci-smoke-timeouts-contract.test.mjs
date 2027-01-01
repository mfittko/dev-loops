// Issue 3251: a hung WebKit smoke job must fail fast instead of waiting the 360-minute GitHub default.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

const ci = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");

test("verify-suite stops after 20 minutes at the latest", () => {
  const block = ci.split(/^  verify-suite:\n/m)[1].split(/^  \S/m)[0];
  assert.match(block, /^    timeout-minutes: 20$/m);
});

// Value: the WebKit setup step plus each run step. viewer-smoke also runs the UI review drive spec.
for (const [job, stepCount] of Object.entries({ "viewer-smoke": 3, "deck-smoke": 2, "article-smoke": 2 })) {
  test(`${job} sets timeout-minutes on the job, the WebKit setup step and the run step`, () => {
    const block = ci.split(new RegExp(`^  ${job}:\\n`, "m"))[1].split(/^  \S/m)[0];
    assert.match(block, /^    timeout-minutes: \d+$/m, "job-level timeout-minutes");
    const steps = block.split(/^      - name: /m).slice(1).filter((s) => !s.startsWith("Check out"));
    assert.equal(steps.length, stepCount, "WebKit setup step and run steps");
    for (const step of steps) assert.match(step, /^        timeout-minutes: \d+$/m, `step timeout-minutes: ${step.split("\n")[0]}`);
  });
}
