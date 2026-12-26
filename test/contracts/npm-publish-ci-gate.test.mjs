import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source = readFileSync(path.join(root, ".github/workflows/npm-publish.yml"), "utf8");
const job = parse(source).jobs.publish;
const names = job.steps.map((step) => step.name);
const gate = job.steps.find((step) => step.name === "Require a successful CI run of the tagged commit");
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();

/** Run the step as GitHub does (`bash -e`), with a stub `gh` that records its arguments. */
function runGate(ghBody) {
  const dir = mkdtempSync(path.join(tmpdir(), "npm-publish-ci-gate-"));
  try {
    const argsFile = path.join(dir, "args");
    writeFileSync(path.join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\n${ghBody}\n`);
    chmodSync(path.join(dir, "gh"), 0o755);
    const result = spawnSync("bash", ["-e", "-c", gate.run], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/n", GITHUB_REF_NAME: "v1.4.0-pre.1" },
    });
    return { ...result, args: existsSync(argsFile) ? readFileSync(argsFile, "utf8").trim().split("\n") : [] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the publish job requires the CI run directly after the on-main check and repeats no suite", () => {
  assert.equal(names.indexOf(gate.name), names.indexOf("Verify release commit is on main") + 1);
  assert.equal(job.permissions.actions, "read");
  assert.doesNotMatch(source, /bun run verify/);
  assert.equal(gate.env.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
  assert.equal(gate["continue-on-error"], undefined);
  assert.equal(gate.if, undefined);
});

test("one successful push run of CI on main for the commit passes", () => {
  const result = runGate("echo 1");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.args, [
    "api", "-X", "GET", "repos/o/n/actions/workflows/ci.yml/runs",
    "-f", `head_sha=${head}`, "-f", "event=push", "-f", "branch=main", "-f", "status=success",
    "--jq", ".total_count",
  ]);
});

test("no successful run refuses and prints the commit, the CI rerun and the publish dispatch", () => {
  const result = runGate("echo 0");
  assert.notEqual(result.status, 0);
  assert.ok(result.stdout.includes(head), result.stdout);
  assert.ok(result.stdout.includes(`gh run list --workflow ci.yml --commit ${head}`), result.stdout);
  assert.ok(result.stdout.includes("gh run rerun <run-id> --failed"), result.stdout);
  assert.ok(result.stdout.includes("gh workflow run npm-publish.yml --ref v1.4.0-pre.1"), result.stdout);
});

test("a failing gh or an empty count refuses", () => {
  assert.notEqual(runGate("echo 1; exit 1").status, 0);
  assert.notEqual(runGate("true").status, 0);
});
