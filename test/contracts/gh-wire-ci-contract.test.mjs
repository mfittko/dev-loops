// The gh-wire job runs only when the classifier asks for it, and `verify` fails closed on it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "bun:test";

const ci = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
const job = (name) => ci.split(new RegExp(`^  ${name}:\\n`, "m"))[1].split(/^  \S/m)[0];

test("the gh-wire job is conditional on the changes output and runs the package tests", () => {
  assert.match(job("changes"), /^      gh_wire: \$\{\{ steps\.smoke-scope\.outputs\.gh_wire \}\}$/m);
  assert.match(job("changes"), /echo 'gh_wire=true'/, "no usable diff base forces the job");
  assert.match(job("gh-wire"), /^    if: needs\.changes\.outputs\.gh_wire == 'true'$/m);
  assert.match(job("gh-wire"), /run: bun run test:gh-wire$/m);
});

test("the changed-file list keeps the source path of a rename", () => {
  assert.match(job("changes"), /git -c core\.quotePath=false diff --no-renames --name-only "\$BASE_SHA" "\$HEAD_SHA" > /);
});

test("verify passes a successful or skipped gh-wire job and fails a failed or cancelled one", () => {
  assert.match(job("verify"), /needs: \[[^\]]*\bgh-wire\b[^\]]*\]/);
  const line = job("verify").split("\n").find((l) => l.includes("needs.gh-wire.result"));
  const exitCode = (result) => {
    const script = line.replaceAll("${{ needs.gh-wire.result }}", result);
    try {
      execFileSync("bash", ["-c", script], { timeout: 10_000 });
      return 0;
    } catch (error) {
      return error.status;
    }
  };
  assert.deepEqual(["success", "skipped", "failure", "cancelled"].map(exitCode), [0, 0, 1, 1]);
});
