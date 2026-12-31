// What a command answers when GitHub rejects its write, for the commands that compared a `gh` text. Each row
// runs the command as a process. The third comparison, the Copilot reviewer that cannot be requested, has its
// row in request-copilot-review.test.mjs.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { runNode, writeGhStub } from "../_helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const ROWS = [
  [
    "a milestone title in use is refused as title_exists",
    ["scripts/github/milestone.mts", "create", "--repo", "o/n", "--title", "v1"],
    { exitCode: 1, stdout: JSON.stringify({ errors: [{ resource: "Milestone", code: "already_exists", field: "title" }] }), stderr: "gh: Validation Failed (HTTP 422)" },
    { code: 1, stream: "stderr", fields: { ok: false, reason: "title_exists" } },
  ],
  [
    "a label that exists is a success without a new label",
    ["scripts/github/create-label.mts", "--repo", "o/n", "--name", "gate:full"],
    { exitCode: 1, stderr: 'label with name "gate:full" already exists; use `--force` to update its color and description' },
    { code: 0, stream: "stdout", fields: { ok: true, created: false, alreadyExists: true, name: "gate:full" } },
  ],
];

for (const [name, [script, ...args], answer, expected] of ROWS) {
  test(name, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "devloops-refusals-"));
    try {
      const { env } = await writeGhStub(dir, [answer]);
      const result = await runNode(path.join(ROOT, script), args, { env, cwd: ROOT });
      assert.equal(result.code, expected.code, result.stderr);
      const out = JSON.parse(result[expected.stream]);
      assert.deepEqual(Object.fromEntries(Object.keys(expected.fields).map((key) => [key, out[key]])), expected.fields);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
