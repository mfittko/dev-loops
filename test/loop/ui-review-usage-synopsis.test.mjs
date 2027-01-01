import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/loop");
const SCRIPTS = [
  "ui-review-provision.mjs",
  "ui-review-drive.mjs",
  "ui-review-diagnose.mjs",
  "ui-review-report.mjs",
  "ui-review-submit.mjs",
  "ui-review-teardown.mjs",
];

for (const script of SCRIPTS) {
  test(`${script} synopsis line lists [--out <p>]`, () => {
    const result = spawnSync("node", [resolveScriptPath(path.join(SCRIPTS_DIR, script)), "--help"], { encoding: "utf8", timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    const synopsis = result.stdout.split("\n").map((line) => line.trimStart()).find((line) => line.startsWith(script));
    assert.ok(synopsis, `${script} --help prints a synopsis line`);
    assert.ok(synopsis.includes("[--out <p>]"), `synopsis of ${script} lists [--out <p>]: ${synopsis}`);
  });
}
