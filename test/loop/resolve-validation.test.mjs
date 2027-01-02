import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { defaultReadCi, parseResolveValidationArgs, readBaseValidation, readCheckoutValidation, resolveValidation, validationDifferenceRefusal } from "../../scripts/loop/resolve-validation.mts";
import { buildValidationResultsPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { runNode, useGhBridge } from "../_helpers.mjs";
import { CI_SCENARIOS, scenarioStub } from "../github/_replaced-run-fixture.mjs";

// The run list of `defaultReadCi`, for a case whose `read` seam answers the PR itself.
const noWorkflowRuns = () => useGhBridge(async () => ({ code: 0, stdout: "[{\"workflow_runs\":[]}]", stderr: "" }));

// Hermetic: the default PR title reader would otherwise shell out to gh.
process.env.DEVLOOPS_SKIP_PR_TITLE_READ = "1";
// Ignore the machine global git config and excludes so fixture repos see only their own .gitignore.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";

const LEGACY = fileURLToPath(new URL("../../scripts/loop/run-gate-validation.mts", import.meta.url));
const CLI = fileURLToPath(new URL("../../cli/index.mjs", import.meta.url));
const bunVersion = execFileSync("bun", ["--version"], { encoding: "utf8" }).trim();

async function fixture(extraScripts = {}, pinnedBunVersion = bunVersion) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "resolve-validation-"));
  await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({
    name: "fixture", packageManager: `bun@${pinnedBunVersion}`,
    scripts: { verify: "bun scripts/verify.mjs", test: "bun run verify", passing: "bun scripts/docs/validate-rule-ownership.mjs", "test:scripts": "bun scripts/docs/validate-links.mjs", "test:all": "bun scripts/run-bun-test.mjs --all", "test:docs": "bun scripts/docs/validate-decision-records.mjs", "test:workflows": "bun scripts/github/lint-workflows.mjs", ...extraScripts },
  }));
  await mkdir(path.join(repoRoot, "scripts"));
  await mkdir(path.join(repoRoot, "scripts", "docs"));
  await mkdir(path.join(repoRoot, "scripts", "github"));
  await writeFile(path.join(repoRoot, ".gitignore"), "tmp/\n");
  await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nvalidation:\n  mode: local\n");
  for (const name of ["verify", "passing", "suite", "all", "docs", "workflows"]) {
    await writeFile(path.join(repoRoot, "scripts", `${name}.mjs`), `console.log('${name}-ran')`);
  }
  await writeFile(path.join(repoRoot, "scripts", "fail.mjs"), "console.error('fixture failure'); process.exit(2);\n");
  for (const name of ["docs/validate-rule-ownership", "docs/validate-links", "docs/validate-decision-records", "github/lint-workflows", "run-bun-test"]) {
    await writeFile(path.join(repoRoot, "scripts", `${name}.mjs`), `console.log('${name}-ran')`);
  }
  execFileSync("git", ["init", "-q"], { cwd: repoRoot });
  execFileSync("git", ["add", "package.json", ".gitignore", ".devloops", "scripts"], { cwd: repoRoot });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], { cwd: repoRoot });
  addOrigin(repoRoot);
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  return { repoRoot, headSha };
}

// Publish HEAD as origin/main (the trusted base the validation block is read from).
function addOrigin(repoRoot) {
  // Kept inside .git so removing the fixture repo removes the remote too.
  const remote = path.join(repoRoot, ".git", "fake-origin.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["remote", "add", "origin", remote], { cwd: repoRoot });
  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
  execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
  execFileSync("git", ["remote", "set-head", "origin", "main"], { cwd: repoRoot });
}

const args = (headSha, profile = "full-repository", gate = "draft_gate") => ["--profile", profile, "--repo", "owner/repo", "--pr", "1", "--gate", gate, "--head-sha", headSha];

test("--profile=<value> parses like --profile <value>", () => {
  const sha = "a".repeat(40);
  const rest = ["--repo", "owner/repo", "--pr", "1", "--gate", "draft_gate", "--head-sha", sha, "--suite", "test:x"];
  const spaced = parseResolveValidationArgs(["--profile", "targeted", ...rest]);
  assert.deepEqual(parseResolveValidationArgs(["--profile=targeted", ...rest]), spaced);
  assert.throws(() => parseResolveValidationArgs(["--profile=", ...rest]), /exactly one --profile/);
  assert.throws(() => parseResolveValidationArgs(["--profile=targeted", "--profile", "targeted", ...rest]), /exactly one --profile/);
});

test("full validation resolves through gate CLI and preserves the legacy artifact", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(out.code, 0, out.stderr);
    const result = JSON.parse(out.stdout);
    assert.equal(result.status, "complete");
    assert.equal(result.profile, "full-repository");
    assert.equal(result.headSha, headSha);
    assert.equal(result.toolchain, `bun@${bunVersion}`);
    assert.equal(result.artifact.suites[0].command, "bun run verify");
    assert.deepEqual(JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8")), result.artifact);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("failed full suite returns an unsuccessful public result and retains failure artifact", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "scripts", `verify.mjs`), "console.error('fixture failure'); process.exit(2);\n");
    execFileSync("git", ["add", "scripts/verify.mjs"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "failing verifier"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(out.code, 1);
    const result = JSON.parse(out.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(result.artifact.allPassed, false);
    assert.equal(result.allPassed, false);
    assert.equal(result.allPassed, result.artifact.allPassed);
    assert.equal(result.artifact.suites[0].exitCode, 2);
    assert.deepEqual(JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8")), result.artifact);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

async function assertTypedIncompleteArtifact(repoRoot, headSha, profile, reasonPattern) {
  const artifactPath = buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha, tmpRoot: "tmp" });
  const artifact = JSON.parse(await readFile(path.join(repoRoot, artifactPath), "utf8"));
  assert.equal(artifact.status, "incomplete");
  assert.equal(artifact.ok, false);
  assert.equal(artifact.allPassed, false);
  assert.equal(artifact.repo, "owner/repo");
  assert.equal(artifact.pr, 1);
  assert.equal(artifact.gate, "draft_gate");
  assert.equal(artifact.headSha, headSha);
  assert.equal(artifact.profile, profile);
  assert.match(artifact.reason, reasonPattern);
  assert.ok(!Number.isNaN(Date.parse(artifact.generatedAt)));
  assert.deepEqual(artifact.suites, []);
  return artifactPath;
}

test("wrong installed Bun version returns incomplete and writes a typed incomplete artifact", async () => {
  const { repoRoot, headSha } = await fixture({}, "0.0.0");
  try {
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(out.code, 1);
    const result = JSON.parse(out.stdout);
    assert.equal(result.ok, false);
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /differs from bun@0\.0\.0/);
    assert.equal(result.artifact, undefined);
    const artifactPath = await assertTypedIncompleteArtifact(repoRoot, headSha, "full-repository", /differs from bun@0\.0\.0/);
    assert.equal(result.artifactPath, artifactPath);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a repo without a pinned Bun writes a typed incomplete artifact at the requested head", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const packageJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
    delete packageJson.packageManager;
    await writeFile(path.join(repoRoot, "package.json"), JSON.stringify(packageJson));
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "unpin bun"], { cwd: repoRoot });
    const unpinnedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation(parseResolveValidationArgs([...args(unpinnedHead, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.equal(result.ok, false);
    await assertTypedIncompleteArtifact(repoRoot, unpinnedHead, "targeted", /does not pin an exact Bun version/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("legacy runner cannot launch full aliases or the component-suite composition", async () => {
  const { repoRoot, headSha } = await fixture({ "test:quick": "bun run verify" });
  try {
    for (const suite of ["verify", "test"]) {
      const out = await runNode(LEGACY, ["--repo", "owner/repo", "--pr", "1", "--gate", "draft_gate", "--head-sha", headSha, "--suite", suite], { cwd: repoRoot });
      assert.equal(out.code, 1, suite);
      assert.match(out.stderr, /resolve-validation/);
    }
    const composed = await runNode(LEGACY, ["--repo", "owner/repo", "--pr", "1", "--gate", "draft_gate", "--head-sha", headSha, "--suite", "test:all", "--suite", "test:docs", "--suite", "test:workflows"], { cwd: repoRoot });
    assert.equal(composed.code, 1);
    assert.match(composed.stderr, /resolve-validation/);
    const alias = await runNode(LEGACY, ["--repo", "owner/repo", "--pr", "1", "--gate", "draft_gate", "--head-sha", headSha, "--suite", "test:quick"], { cwd: repoRoot });
    assert.equal(alias.code, 1);
    assert.match(alias.stderr, /resolve-validation/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("targeted resolver rejects a full alias before it runs", async () => {
  const { repoRoot, headSha } = await fixture({ "test:quick": "bun run verify" });
  try {
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha, "targeted"), "--suite", "test:quick"], { cwd: repoRoot });
    assert.equal(out.code, 1);
    const result = JSON.parse(out.stdout);
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /full-repository/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("both validation entrypoints reject a full alias with trailing arguments", async () => {
  const { repoRoot, headSha } = await fixture({ "test:full": "bun run verify", "test:quick": "bun run test:full --silent" });
  try {
    const legacy = await runNode(LEGACY, ["--repo", "owner/repo", "--pr", "1", "--gate", "draft_gate", "--head-sha", headSha, "--suite", "test:quick"], { cwd: repoRoot });
    assert.equal(legacy.code, 1);
    assert.match(legacy.stderr, /Cannot classify package script/);
    assert.doesNotMatch(legacy.stdout, /verify-ran/);

    const targeted = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha, "targeted"), "--suite", "test:quick"], { cwd: repoRoot });
    assert.equal(targeted.code, 1);
    const result = JSON.parse(targeted.stdout);
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /Cannot classify package script/);
    assert.equal(result.artifact, undefined);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("head and toolchain failures are typed incomplete", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const options = parseResolveValidationArgs(args(headSha));
    const wrongHead = await resolveValidation({ ...options, headSha: "a".repeat(40) }, { repoRoot });
    assert.equal(wrongHead.status, "incomplete");
    assert.equal(wrongHead.ok, false);
    const missingBun = await resolveValidation(options, { repoRoot, env: { PATH: "/nonexistent" } });
    assert.equal(missingBun.status, "incomplete");
    assert.equal(missingBun.ok, false);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a worktree HEAD that differs from the requested head leaves no artifact", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const requestedHead = "a".repeat(40);
    const artifactPath = path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha: requestedHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, '{"allPassed":true}\n');
    const result = await resolveValidation({ ...parseResolveValidationArgs(args(headSha)), headSha: requestedHead }, { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /differs from requested head/);
    await assert.rejects(readFile(artifactPath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a head check that cannot confirm the requested head leaves no artifact", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "resolve-validation-unborn-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repoRoot });
    const requestedHead = "a".repeat(40);
    const artifactPath = path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha: requestedHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, '{"allPassed":true}\n');
    const result = await resolveValidation({ ...parseResolveValidationArgs(args(requestedHead)), headSha: requestedHead }, { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.equal(result.ok, false);
    assert.equal(result.artifactPath, undefined);
    await assert.rejects(readFile(artifactPath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("an exception after the head check confirms a clean requested head writes a typed incomplete artifact", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "package.json"), "{ not json");
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "invalid package.json"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation({ ...parseResolveValidationArgs(args(headSha)), headSha }, { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.equal(result.ok, false);
    await assertTypedIncompleteArtifact(repoRoot, headSha, "full-repository", /JSON/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a suite that moves HEAD before a later step throws leaves no artifact", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "scripts", `verify.mjs`), "import { execFileSync } from 'node:child_process'; import { rmSync } from 'node:fs'; execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'x']); rmSync('tmp', { recursive: true, force: true });\n");
    execFileSync("git", ["add", "scripts/verify.mjs"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "head mover that removes the log dir"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /ENOENT/);
    assert.equal(result.artifactPath, undefined);
    const artifactPath = path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    await assert.rejects(readFile(artifactPath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a HEAD move during the complete artifact write removes the artifact", async () => {
  const { repoRoot, headSha } = await fixture();
  const shimDir = await mkdtemp(path.join(os.tmpdir(), "resolve-validation-git-shim-"));
  try {
    // The third `git rev-parse HEAD` is the post-write check: report a moved HEAD there.
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const counter = path.join(shimDir, "count");
    await writeFile(path.join(shimDir, "git"), [
      "#!/bin/sh",
      `if [ "$1" = rev-parse ] && [ "$2" = HEAD ]; then`,
      `  n=$(( $(cat '${counter}' 2>/dev/null || echo 0) + 1 )); echo $n > '${counter}'`,
      `  if [ $n -ge 3 ]; then echo ${"b".repeat(40)}; exit 0; fi`,
      "fi",
      `exec '${realGit}' "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH}` };
    const result = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot, env });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /moved during the artifact write/);
    assert.equal(result.artifactPath, undefined);
    const artifactPath = path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    await assert.rejects(readFile(artifactPath), /ENOENT/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(shimDir, { recursive: true, force: true });
  }
});

test("targeted profile rejects a full suite and allows an exact targeted script", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const options = parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]);
    const result = await resolveValidation(options, { repoRoot });
    assert.equal(result.status, "complete");
    assert.equal(result.artifact.suites[0].name, "test:scripts");
    const rejected = await resolveValidation({ ...options, suites: ["verify"] }, { repoRoot });
    assert.equal(rejected.status, "incomplete");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("incomplete resolution replaces earlier same-head passing evidence with a typed incomplete artifact", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const options = parseResolveValidationArgs(args(headSha));
    const complete = await resolveValidation(options, { repoRoot });
    assert.equal(complete.status, "complete");
    const stalePath = path.join(repoRoot, complete.artifactPath);
    assert.equal(JSON.parse(await readFile(stalePath, "utf8")).allPassed, true);
    const incomplete = await resolveValidation({ ...options, profile: "targeted" }, { repoRoot });
    assert.equal(incomplete.status, "incomplete");
    await assertTypedIncompleteArtifact(repoRoot, headSha, "targeted", /targeted profile cannot run full-repository/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("targeted gate refuses a dot-segment alias to full verification", async () => {
  const { repoRoot, headSha } = await fixture({ "test:quick": "bun scripts/../scripts/verify.mjs" });
  try {
    const options = parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:quick"]);
    const result = await resolveValidation(options, { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /targeted profile cannot run full-repository/);
    assert.equal(result.artifact, undefined);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("targeted profile without an explicit suite is incomplete and runs nothing", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const complete = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(complete.code, 0, complete.stderr);
    const stalePath = path.join(repoRoot, JSON.parse(complete.stdout).artifactPath);
    assert.equal(JSON.parse(await readFile(stalePath, "utf8")).allPassed, true);
    const out = await runNode(CLI, ["gate", "resolve-validation",
      "--profile", "targeted", "--repo", " owner/repo ", "--pr", "01",
      "--gate", "draft_gate", "--gate", "DRAFT_GATE", "--head-sha", headSha.toUpperCase(),
      "--tmp-root", " tmp ",
    ], { cwd: repoRoot });
    assert.equal(out.code, 1);
    const result = JSON.parse(out.stdout);
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /explicit --suite/);
    assert.equal(result.artifact, undefined);
    await assert.rejects(readFile(stalePath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--fields with --silent exits 2 and removes the stale artifact", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const complete = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(complete.code, 0, complete.stderr);
    const stalePath = path.join(repoRoot, JSON.parse(complete.stdout).artifactPath);
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha), "--fields", "ok", "--silent"], { cwd: repoRoot });
    assert.equal(out.code, 2, out.stderr);
    await assert.rejects(readFile(stalePath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("parse failure cannot remove a validation artifact outside the repo", async () => {
  const { repoRoot, headSha } = await fixture();
  const externalRoot = await mkdtemp(path.join(os.tmpdir(), "external-validation-"));
  try {
    // Relative escape and absolute relocated root: both resolve outside the checkout.
    for (const tmpRoot of [path.relative(repoRoot, externalRoot), externalRoot]) {
      const artifactPath = path.resolve(repoRoot, buildValidationResultsPath({
        repo: "owner/repo", pr: 1, gate: "draft_gate", headSha, tmpRoot,
      }));
      await mkdir(path.dirname(artifactPath), { recursive: true });
      await writeFile(artifactPath, '{"allPassed":true}\n');
      const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha, "targeted"), "--tmp-root", tmpRoot], { cwd: repoRoot });
      assert.equal(out.code, 1);
      assert.equal(JSON.parse(out.stdout).status, "incomplete");
      assert.equal(JSON.parse(await readFile(artifactPath, "utf8")).allPassed, true);
    }
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(externalRoot, { recursive: true, force: true });
  }
});

test("dirty worktree cannot claim validation at the committed head", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "package.json"), `${await readFile(path.join(repoRoot, "package.json"), "utf8")}\n`);
    const result = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /clean worktree/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("an untracked .pi/agents directory does not make the tree dirty, another untracked file does", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    await mkdir(path.join(repoRoot, ".pi", "agents"), { recursive: true });
    await writeFile(path.join(repoRoot, ".pi", "agents", "x.agent.md"), "x\n");
    const ok = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.doesNotMatch(ok.reason ?? "", /clean worktree/);
    await writeFile(path.join(repoRoot, "stray.txt"), "x\n");
    const dirty = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(dirty.status, "incomplete");
    assert.match(dirty.reason, /clean worktree/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("an untracked .pi/agents symlink makes the tree dirty", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    await mkdir(path.join(repoRoot, ".pi"), { recursive: true });
    await symlink("../scripts", path.join(repoRoot, ".pi", "agents"));
    const dirty = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(dirty.status, "incomplete");
    assert.match(dirty.reason, /clean worktree/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a tracked modified file under .pi/agents still makes the tree dirty", async () => {
  const { repoRoot } = await fixture();
  try {
    await mkdir(path.join(repoRoot, ".pi", "agents"), { recursive: true });
    await writeFile(path.join(repoRoot, ".pi", "agents", "x.agent.md"), "x\n");
    execFileSync("git", ["add", "-f", ".pi/agents/x.agent.md"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "track agent"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    await writeFile(path.join(repoRoot, ".pi", "agents", "x.agent.md"), "changed\n");
    const dirty = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(dirty.status, "incomplete");
    assert.match(dirty.reason, /clean worktree/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("suite changes to tracked files leave typed incomplete evidence and no complete artifact", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "scripts", `verify.mjs`), "import { appendFileSync } from 'node:fs'; appendFileSync('package.json', '\\n');\n");
    execFileSync("git", ["add", "scripts/verify.mjs"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "mutator"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    assert.equal(out.code, 1);
    const result = JSON.parse(out.stdout);
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /changed the worktree/);
    assert.equal(result.artifact, undefined);
    await assertTypedIncompleteArtifact(repoRoot, headSha, "full-repository", /changed the worktree/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a suite that moves HEAD leaves no artifact", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, "scripts", `verify.mjs`), "import { execFileSync } from 'node:child_process'; execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'x']);\n");
    execFileSync("git", ["add", "scripts/verify.mjs"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "head mover"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /changed the worktree: worktree HEAD .* differs from requested head/);
    const artifactPath = path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha, tmpRoot: "tmp" }));
    await assert.rejects(readFile(artifactPath), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});
// Advance origin/main past the fixture head: the head stays checked out and clean.
function advanceOrigin(repoRoot) {
  const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8" }).trim();
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "newer base commit");
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("reset", "-q", "--hard", "HEAD~1");
}

test("a draft_gate run at a stale-base head still runs validation", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    advanceOrigin(repoRoot);
    const options = parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]);
    assert.equal((await resolveValidation(options, { repoRoot })).status, "complete");
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(`${repoRoot}-origin.git`, { recursive: true, force: true });
  }
});

test("issue 2885: a stale-base head is incomplete and names the remedy for a pre_approval_gate; a current head runs", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const options = parseResolveValidationArgs([...args(headSha, "targeted", "pre_approval_gate"), "--suite", "test:scripts"]);
    assert.equal((await resolveValidation(options, { repoRoot, readCi: ciReader(headSha, "SUCCESS") })).status, "complete");
    advanceOrigin(repoRoot);
    const stale = await resolveValidation(options, { repoRoot });
    assert.equal(stale.status, "incomplete");
    assert.match(stale.reason, /^base_stale_integrate_first: head [0-9a-f]{40} does not contain origin\/main; newer commits: [0-9a-f]+ newer base commit\./);
    assert.match(stale.reason, /Merge origin\/main into the branch via scripts\/loop\/resolve-pr-conflicts\.mjs\. Never rebase a pushed branch\. Never force-push\./);
    assert.equal(JSON.parse(await readFile(path.join(repoRoot, stale.artifactPath), "utf8")).allPassed, false);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(`${repoRoot}-origin.git`, { recursive: true, force: true });
  }
});

// A repo with no package.json (Rust, Rails, config-only) and a given .devloops.
async function bareFixture(devloops, { origin = true } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "resolve-validation-bare-"));
  await writeFile(path.join(repoRoot, ".gitignore"), "tmp/\n");
  await writeFile(path.join(repoRoot, ".devloops"), devloops);
  execFileSync("git", ["init", "-q"], { cwd: repoRoot });
  execFileSync("git", ["add", ".gitignore", ".devloops"], { cwd: repoRoot });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], { cwd: repoRoot });
  if (origin) addOrigin(repoRoot);
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  return { repoRoot, headSha };
}

const rollup = (conclusion) => [{ name: "ci", status: "COMPLETED", conclusion }];
const ciReader = (headSha, conclusion) => async () => ({ headSha, rollup: conclusion === null ? [] : rollup(conclusion) });

test("ci-only without package.json records a complete ci-authoritative artifact and runs no suite", async () => {
  for (const devloops of ["version: 1\n", "version: 1\nvalidation:\n  mode: ci-only\n"]) {
    const { repoRoot, headSha } = await bareFixture(devloops);
    try {
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.status, "complete");
      assert.equal(result.ok, true);
      assert.equal(result.artifact.authority, "ci-authoritative");
      assert.equal(result.artifact.allPassed, true);
      assert.deepEqual(result.artifact.suites, []);
      assert.equal(result.artifact.headSha, headSha);
      assert.doesNotMatch(JSON.stringify(result), /package\.json|ENOENT/);
      assert.deepEqual(JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8")), result.artifact);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  }
});

test("a same-head ci-only rerun with an unchanged outcome keeps the validation file byte-identical", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: ci-only\n");
  try {
    const run = (conclusion) => resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, conclusion) });
    const first = await run("SUCCESS");
    const file = path.join(repoRoot, first.artifactPath);
    const before = await readFile(file, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await run("SUCCESS");
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(second.artifactPath, first.artifactPath);
    assert.equal(second.status, "complete");
    assert.equal(second.artifact.generatedAt, first.artifact.generatedAt);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a same-head ci-only rerun whose outcome changed rewrites the validation file", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: ci-only\n");
  try {
    const run = (conclusion) => resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, conclusion) });
    await run("SUCCESS");
    const red = await run("FAILURE");
    assert.equal(red.status, "failed");
    const written = JSON.parse(await readFile(path.join(repoRoot, red.artifactPath), "utf8"));
    assert.equal(written.allPassed, false);
    assert.equal(written.status, "failed");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

// An unconfigured base (no .devloops, no validation key, or an empty block) with a package.json and no Bun on PATH.
async function unconfiguredFixture(kind) {
  const { repoRoot } = await bareFixture(kind === "empty block" ? "version: 1\nvalidation: {}\n" : "version: 1\n");
  await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({ name: "consumer", packageManager: `bun@${bunVersion}`, scripts: { verify: `touch ${path.join(repoRoot, "MARKER")}` } }));
  execFileSync("git", ["add", "package.json"], { cwd: repoRoot });
  if (kind === "no .devloops") execFileSync("git", ["rm", "-q", ".devloops"], { cwd: repoRoot });
  commit(repoRoot, "unconfigured consumer");
  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
  execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
  return { repoRoot, headSha: headOf(repoRoot) };
}

test("an unconfigured repo with no CI checks resolves not_configured, runs no suite and needs no Bun", async () => {
  const loopOnly = async ({ headSha }) => ({ headSha, rollup: [{ name: "gate-evidence-runner", status: "COMPLETED", conclusion: "SUCCESS" }] });
  for (const kind of ["no .devloops", "no validation key", "empty block"]) {
    for (const rollupKind of ["empty", "loop-derived only"]) {
      const { repoRoot, headSha } = await unconfiguredFixture(kind);
      try {
        const readCi = rollupKind === "empty" ? ciReader(headSha, null) : async () => loopOnly({ headSha });
        const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi, env: { PATH: "/usr/bin:/bin" } });
        assert.equal(result.status, "not_configured", `${kind} / ${rollupKind}`);
        assert.equal(result.ok, true);
        assert.equal(result.allPassed, false);
        assert.match(result.warning, /^validation not performed/);
        assert.match(result.warning, /validation\.mode/);
        assert.match(result.warning, /validation\.fullCommand/);
        assert.equal(existsSync(path.join(repoRoot, "MARKER")), false);
        const artifact = JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8"));
        assert.equal(artifact.status, "not_configured");
        assert.equal(artifact.ok, true);
        assert.equal(artifact.allPassed, false);
        assert.deepEqual(artifact.suites, []);
        assert.equal(artifact.warning, result.warning);
        assert.equal(artifact.headSha, headSha);
      } finally { await rm(repoRoot, { recursive: true, force: true }); }
    }
  }
});

test("an unconfigured repo keeps ci-authoritative complete on green CI and failed on red CI", async () => {
  const { repoRoot, headSha } = await unconfiguredFixture("no validation key");
  try {
    const green = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(green.status, "complete");
    assert.equal(green.artifact.authority, "ci-authoritative");
    const red = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "FAILURE") });
    assert.equal(red.status, "failed");
    assert.equal(red.ok, false);
    const pending = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: async () => ({ headSha, rollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] }) });
    assert.equal(pending.status, "incomplete");
    const wrong = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader("b".repeat(40), null) });
    assert.equal(wrong.status, "incomplete");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a failed trusted-base fetch resolves incomplete with the token and a re-runnable recovery", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    execFileSync("git", ["remote", "set-url", "origin", path.join(repoRoot, "no-such-remote.git")], { cwd: repoRoot });
    for (const extra of [[], ["--suite", "passing", "--tmp-root", "tmp/other dir"]]) {
      const options = parseResolveValidationArgs([...args(headSha, extra.length ? "targeted" : "full-repository", "pre_approval_gate"), ...extra]);
      const result = await resolveValidation(options, { repoRoot });
      assert.equal(result.status, "incomplete");
      assert.match(result.reason, /^trusted_base_fetch_failed: .*git fetch origin main failed/);
      assert.match(result.recovery, /^dev-loops-run --repo-root \S+ cli\/index\.mjs gate resolve-validation /);
      assert.ok(result.recovery.includes(`--repo-root ${repoRoot} `));
      assert.ok(result.recovery.includes(`--gate pre_approval_gate --head-sha ${headSha}`));
      // The command parses back to the same request.
      const argv = execFileSync("sh", ["-c", `printf '%s\\0' ${result.recovery.split(" resolve-validation ")[1]}`], { encoding: "utf8" }).split("\0").filter(Boolean);
      assert.deepEqual(parseResolveValidationArgs(argv), options);
      const artifact = JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8"));
      assert.equal(artifact.reason, result.reason);
      assert.deepEqual(artifact.suites, []);
      assert.equal(artifact.recovery, undefined);
    }
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("an explicit ci-only block with an empty rollup stays incomplete", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: ci-only\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, null) });
    assert.equal(result.status, "incomplete");
    assert.equal(result.ok, false);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("ci-only fails closed on red, pending, missing and wrong-head CI", async () => {
  for (const [devloops, absent] of [["version: 1\n", true], ["version: 1\nvalidation:\n  mode: ci-only\n", false]]) {
  const { repoRoot, headSha } = await bareFixture(devloops);
  try {
    const other = "b".repeat(40);
    const cases = [
      [ciReader(headSha, "FAILURE"), "failed", /failure/],
      absent ? [ciReader(headSha, null), "not_configured"] : [ciReader(headSha, null), "incomplete", /none/],
      ...(absent ? [[async () => ({ headSha, rollup: null }), "incomplete", /none/]] : []),
      [async () => ({ headSha, rollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] }), "incomplete", /pending/],
      [ciReader(other, "SUCCESS"), "incomplete", /differs/],
      [ciReader(headSha, "SKIPPED"), "incomplete", /ran no checks/],
      [ciReader(headSha, "NEUTRAL"), "incomplete", /ran no checks/],
      [async () => ({ headSha, rollup: [{ name: "ci", status: "COMPLETED", conclusion: "SKIPPED" }, { name: "lint", status: "COMPLETED", conclusion: "NEUTRAL" }] }), "incomplete", /ran no checks/],
      [async () => ({ headSha, rollup: [{ name: "gate-evidence-runner", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "ci", status: "COMPLETED", conclusion: "SKIPPED" }] }), "incomplete", /ran no checks/],
      [async () => { throw new Error("gh unavailable"); }, "incomplete", /gh unavailable/],
    ];
    for (const [readCi, status, reason] of cases) {
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi });
      assert.equal(result.status, status);
      assert.equal(result.ok, status === "not_configured");
      const artifact = JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8"));
      assert.equal(artifact.allPassed, false);
      assert.equal(artifact.authority, undefined);
      if (reason) assert.match(artifact.reason, reason);
      assert.doesNotMatch(result.reason ?? "", /^trusted_base_fetch_failed/);
    }
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
  }
});

test("a PR that adds a local validation block to an unconfigured base runs nothing and resolves incomplete", async () => {
  const { repoRoot, headSha: baseSha } = await bareFixture("version: 1\n");
  const marker = path.join(repoRoot, "MARKER");
  try {
    await writeFile(path.join(repoRoot, ".devloops"), `version: 1\nvalidation:\n  mode: local\n  fullCommand: touch ${marker}\n`);
    commit(repoRoot, "pr adds validation");
    const headSha = headOf(repoRoot);
    assert.notEqual(headSha, baseSha);
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, null) });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /differs from the base branch.*config-source change/);
    assert.equal(existsSync(marker), false);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("ci-only completes when a SUCCESS check run or status context sits beside SKIPPED entries", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\n");
  try {
    for (const rollup of [
      [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      [{ context: "ci/status", state: "SUCCESS" }],
      [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "docs", status: "COMPLETED", conclusion: "SKIPPED" }, { name: "lint", status: "COMPLETED", conclusion: "NEUTRAL" }],
    ]) {
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: async () => ({ headSha, rollup }) });
      assert.equal(result.status, "complete");
    }
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a mapped targeted request in a ci-only repo without package.json resolves through current-head CI", async () => {
  const devloops = "version: 1\nvalidation:\n  paths:\n    - match: \"spec/models/**\"\n      surface: models\n      commands: [\"bundle exec rspec {path}\"]\n      gateSuites: [models]\n";
  const { repoRoot, headSha } = await bareFixture(devloops);
  try {
    const targeted = parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "models"]);
    const green = await resolveValidation(targeted, { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(green.status, "complete");
    assert.equal(green.artifact.authority, "ci-authoritative");
    assert.doesNotMatch(JSON.stringify(green), /package\.json|ENOENT/);
    const red = await resolveValidation(targeted, { repoRoot, readCi: ciReader(headSha, "FAILURE") });
    assert.equal(red.status, "failed");
    assert.equal(red.ok, false);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a targeted request in a local repo without package.json runs the declared full command", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: echo cargo-test-ran\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "models"]), { repoRoot });
    assert.equal(result.status, "complete");
    assert.equal(result.artifact.suites[0].command, "echo cargo-test-ran");
    assert.doesNotMatch(JSON.stringify(result), /package\.json|ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("local mode runs the declared non-Node full command without package.json", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: echo cargo-test-ran\n");
  try {
    let reads = 0;
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: async () => { reads++; return ciReader(headSha, "SUCCESS")(); } });
    assert.equal(reads, 0, "local draft_gate reads no CI");
    assert.equal(result.status, "complete");
    assert.equal(result.artifact.allPassed, true);
    assert.equal(result.artifact.authority, undefined);
    assert.equal(result.artifact.suites[0].command, "echo cargo-test-ran");
    assert.equal(result.artifact.suites[0].exitCode, 0);
    assert.match(result.artifact.suites[0].outputTail, /cargo-test-ran/);
    assert.doesNotMatch(JSON.stringify(result), /package\.json|ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a failing declared command is failed evidence, and local mode without a command keeps the package.json path", async () => {
  const failing = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: exit 3\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(failing.headSha)), { repoRoot: failing.repoRoot });
    assert.equal(result.status, "failed");
    assert.equal(result.artifact.suites[0].exitCode, 3);
  } finally { await rm(failing.repoRoot, { recursive: true, force: true }); }
  const bare = await bareFixture("version: 1\nvalidation:\n  mode: local\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(bare.headSha)), { repoRoot: bare.repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /package\.json/);
  } finally { await rm(bare.repoRoot, { recursive: true, force: true }); }
});

test("a malformed validation config fails closed and the CLI accepts no command argument", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: \"\"\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /fullCommand|validation/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
  assert.throws(() => parseResolveValidationArgs([...args("a".repeat(40)), "--command", "rm -rf /"]), /Unknown argument/);
  assert.throws(() => parseResolveValidationArgs([...args("a".repeat(40)), "--full-command", "rm -rf /"]), /Unknown argument/);
});

// ADR 0137: the validation block is trusted only from the base branch. A PR head that
// edits it yields a typed incomplete artifact and runs no command.
test("a PR head that changes the validation block runs nothing and resolves incomplete", async () => {
  const base = "version: 1\nvalidation:\n  mode: local\n  fullCommand: echo base-ran\n  paths:\n    - match: src/**\n      surface: src\n      commands: [echo one]\n";
  const edits = {
    fullCommand: base.replace("echo base-ran", "touch MARKER"),
    mode: base.replace("mode: local", "mode: ci-only"),
    mixed: base.replace("mode: local", "mode: ci-only").replace("echo one", "echo two"),
  };
  for (const [name, devloops] of Object.entries(edits)) {
    const { repoRoot, headSha: baseSha } = await bareFixture(base);
    const marker = path.join(repoRoot, "MARKER");
    try {
      await writeFile(path.join(repoRoot, ".devloops"), devloops.replace("touch MARKER", `touch ${marker}`));
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      assert.notEqual(headSha, baseSha);
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.status, "incomplete", name);
      assert.match(result.reason, /differs from the base branch.*config-source change/, name);
      const artifact = JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8"));
      assert.equal(artifact.allPassed, false, name);
      assert.deepEqual(artifact.suites, [], name);
      await assert.rejects(readFile(marker), /ENOENT/, name);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  }
});

test("a draft_gate run at a stale head names the base merge when the base changed its validation block", async () => {
  const base = "version: 1\nvalidation:\n  mode: local\n  fullCommand: echo base-ran\n";
  const { repoRoot, headSha } = await bareFixture(base);
  try {
    const git = (...a) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...a], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, ".devloops"), base.replace("echo base-ran", "echo base-changed"));
    git("commit", "-qam", "base changes its validation block");
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    git("reset", "-q", "--hard", "HEAD~1");
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /config-source change.*The head is also stale: base_stale_integrate_first.*origin\/main/s);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(`${repoRoot}-origin.git`, { recursive: true, force: true });
  }
});

test("a draft_gate run at a stale head keeps the config-source refusal when the PR edited its own validation block", async () => {
  const base = "version: 1\nvalidation:\n  mode: local\n  fullCommand: echo base-ran\n";
  const { repoRoot, headSha: baseSha } = await bareFixture(base);
  try {
    const git = (...a) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...a], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, "unrelated.txt"), "x");
    git("add", "unrelated.txt");
    git("commit", "-qm", "base moves on");
    git("push", "-q", "origin", "HEAD:refs/heads/main");
    git("reset", "-q", "--hard", baseSha);
    await writeFile(path.join(repoRoot, ".devloops"), base.replace("echo base-ran", "echo pr-edit"));
    git("commit", "-qam", "pr edit");
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /config-source change/);
    assert.match(result.reason, /base_stale_integrate_first/);
    assert.doesNotMatch(result.reason, /base branch changed its validation config/);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(`${repoRoot}-origin.git`, { recursive: true, force: true });
  }
});

// ADR 0192: a paths-only difference resolves as if there were no difference and runs the BASE command.
test("a paths-only validation block difference is admitted in local and ci-only modes", async () => {
  const rules = (n) => Array.from({ length: n }, (_, i) => `    - match: dir${i}/**\n      surface: s${i}\n      commands: [echo c${i}]\n`).join("");
  for (const mode of ["local", "ci-only"]) {
    const base = `version: 1\nvalidation:\n  mode: ${mode}\n${mode === "local" ? "  fullCommand: echo base-ran\n" : ""}  paths:\n${rules(22)}`;
    const { repoRoot } = await bareFixture(base);
    try {
      await writeFile(path.join(repoRoot, ".devloops"), base + rules(24).slice(rules(22).length));
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.status, "complete", `${mode}: ${result.reason}`);
      if (mode === "local") {
        const log = await readFile(path.join(repoRoot, result.artifact.suites[0].outputPath), "utf8");
        assert.match(log, /base-ran/);
      } else assert.equal(result.artifact.authority, "ci-authoritative");
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  }
});

// DoD replay: PR 2851's real base and head validation blocks (verbatim from da955b464^ and da955b464).
test("PR 2851's real base and head validation blocks are admitted and resolve complete in ci-only mode", async () => {
  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "validation-2851");
  const { repoRoot } = await bareFixture(`version: 1\n${await readFile(path.join(fixtures, "base.yml"), "utf8")}`);
  try {
    await writeFile(path.join(repoRoot, ".devloops"), `version: 1\n${await readFile(path.join(fixtures, "head.yml"), "utf8")}`);
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    assert.equal(validationDifferenceRefusal(readCheckoutValidation(repoRoot).validation, readBaseValidation(repoRoot).validation), null);
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "complete", result.reason);
    assert.equal(result.artifact.authority, "ci-authoritative");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("an empty or dangling checkout settings file is refused with the file and the repair", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "resolve-validation-broken-"));
  const refusal = /do not parse: .*\.devloops: .*Fix or remove the named settings file/;
  try {
    await writeFile(path.join(repoRoot, ".devloops"), "");
    assert.match(readCheckoutValidation(repoRoot).reason, refusal);
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nvalidation:\n  mode: lokal\n");
    assert.match(readCheckoutValidation(repoRoot).reason, /^checkout validation config is malformed: .*\.devloops: validation\.mode: .*Fix or remove the named settings file/);
    await rm(path.join(repoRoot, ".devloops"));
    await symlink(path.join(repoRoot, "gone"), path.join(repoRoot, ".devloops"));
    await writeFile(path.join(repoRoot, ".devloops.yaml"), "version: 1\n");
    assert.match(readCheckoutValidation(repoRoot).reason, refusal);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("the declared command runs without GitHub tokens in its environment", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: env\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, env: { ...process.env, GH_TOKEN: "leak-marker-1", GITHUB_TOKEN: "leak-marker-2", GIT_DIR: "/leak-marker-3", GIT_WORK_TREE: "/leak-marker-4" } });
    assert.equal(result.status, "complete");
    // The full log, not the 4000-char tail, so the check does not depend on the host env size.
    const log = await readFile(path.join(repoRoot, result.artifact.suites[0].outputPath), "utf8");
    assert.match(log, /^PATH=/m);
    assert.doesNotMatch(log, /leak-marker/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("DEV_LOOPS_INSTALL_ENV has no effect on a declared validation command", async () => {
  const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: env\n");
  try {
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, env: { ...process.env, NPM_TOKEN: "leak-marker", DEV_LOOPS_INSTALL_ENV: "NPM_TOKEN" } });
    assert.equal(result.status, "complete");
    const log = await readFile(path.join(repoRoot, result.artifact.suites[0].outputPath), "utf8");
    assert.doesNotMatch(log, /leak-marker/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

// The base block is the only trusted source: an unreadable or malformed one refuses and runs nothing.
test("an unreadable or malformed base validation block resolves incomplete and runs nothing", async () => {
  const good = (marker) => `version: 1\nvalidation:\n  mode: local\n  fullCommand: touch ${marker}\n`;
  const cases = [
    ["no origin base", /cannot read the base branch validation config: .*; run `git remote set-head origin --auto` so that \.devloops of the default branch can be read, then run the command again/, async (repoRoot) => {
      await writeFile(path.join(repoRoot, ".devloops"), good(path.join(repoRoot, "MARKER")));
    }, { origin: false }],
    ["malformed base block", /base branch validation config is malformed: \.devloops on main: validation\.mode: .*git fetch origin/, async (repoRoot) => {
      await writeFile(path.join(repoRoot, ".devloops"), good(path.join(repoRoot, "MARKER")));
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "valid block"], { cwd: repoRoot });
    }, { origin: true, base: "version: 1\nvalidation:\n  mode: sometimes\n" }],
    ["non-object base file", /cannot read the base branch validation config: \.devloops on origin\/main is not a mapping; fix the file on main, run `git fetch origin`, then run the command again/, async (repoRoot) => {
      await writeFile(path.join(repoRoot, ".devloops"), good(path.join(repoRoot, "MARKER")));
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "valid block"], { cwd: repoRoot });
    }, { origin: true, base: "- a\n- b\n" }],
  ];
  for (const [name, reason, prepare, { origin, base = "version: 1\n" }] of cases) {
    const { repoRoot } = await bareFixture(base, { origin });
    try {
      await prepare(repoRoot);
      if (origin) execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "x", "--allow-empty"], { cwd: repoRoot });
      else execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "x"], { cwd: repoRoot });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.status, "incomplete", name);
      assert.match(result.reason, reason, name);
      await assert.rejects(readFile(path.join(repoRoot, "MARKER")), /ENOENT/, name);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  }
});

const pathsRule = (suite) => `version: 1\nvalidation:\n  mode: local\n  paths:\n    - match: "**"\n      surface: all\n      commands: [bun run ${suite}]\n      gateSuites: [${suite}]\n`;

test("with a paths-only edit, resolveValidation runs the requested suites that match the base paths", async () => {
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, ".devloops"), pathsRule("test:docs"));
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "base paths"], { cwd: repoRoot });
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, "x.txt"), "x\n");
    await writeFile(path.join(repoRoot, ".devloops"), pathsRule("test:scripts"));
    execFileSync("git", ["add", "x.txt"], { cwd: repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const result = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:docs"]), { repoRoot });
    assert.equal(result.status, "complete");
    assert.deepEqual(result.artifact.suites.map((s) => s.command), ["bun run test:docs"]);
    // The checkout-selected suite is replaced by the base-selected one: the run resolves as if there were no difference (ADR 0192).
    const checkoutSuite = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:scripts"]), { repoRoot });
    assert.equal(checkoutSuite.status, "complete");
    assert.deepEqual(checkoutSuite.artifact.suites.map((s) => s.command), ["bun run test:docs"]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

// ADR 0192: base paths that select full-repository validation run it, exactly as the equal-paths case does.
for (const [name, editPaths] of [["a paths-only edit", true], ["equal paths", false]]) {
  test(`${name} with a full-repository base selection resolves the full-repository profile with the verify suite`, async () => {
    const { repoRoot } = await fixture();
    try {
      if (editPaths) {
        await writeFile(path.join(repoRoot, ".devloops"), pathsRule("test:scripts"));
        execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
      }
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const result = await resolveValidation(parseResolveValidationArgs(editPaths ? [...args(headSha, "targeted"), "--suite", "test:scripts"] : args(headSha)), { repoRoot });
      assert.equal(result.status, "complete");
      assert.equal(result.profile, "full-repository");
      assert.equal(result.artifact.profile, "full-repository");
      assert.deepEqual(result.artifact.suites.map((x) => x.name), ["verify"]);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

const commandsOnlyRules = () => pathsRule("test:docs").replace('"**"', '["docs/**", ".devloops"]') + '    - match: "tools/**"\n      surface: all\n      commands: [node tools/check.mjs]\n';

// ADR 0192: a changed path whose base rule has commands but no gateSuites contributes no suite; it does not refuse.
for (const [name, editPaths] of [["a paths-only edit", true], ["equal paths", false]]) {
  test(`${name} with a commands-only changed path completes with the base-selected suites`, async () => {
    const { repoRoot } = await fixture();
    try {
      await writeFile(path.join(repoRoot, ".devloops"), commandsOnlyRules());
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "base paths"], { cwd: repoRoot });
      execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
      execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
      await mkdir(path.join(repoRoot, "docs"), { recursive: true });
      await mkdir(path.join(repoRoot, "tools"), { recursive: true });
      await writeFile(path.join(repoRoot, "docs", "a.md"), "a\n");
      await writeFile(path.join(repoRoot, "tools", "b.txt"), "x\n");
      if (editPaths) await writeFile(path.join(repoRoot, ".devloops"), pathsRule("test:scripts"));
      execFileSync("git", ["add", "docs/a.md", "tools/b.txt"], { cwd: repoRoot });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "pr edit"], { cwd: repoRoot });
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
      const result = await resolveValidation(parseResolveValidationArgs([...args(headSha, "targeted"), "--suite", "test:docs"]), { repoRoot });
      assert.equal(result.status, "complete");
      assert.deepEqual(result.artifact.suites.map((s) => s.command), ["bun run test:docs"]);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

test("a hung CI read times out so the gate resolves incomplete", async () => {
  noWorkflowRuns();
  await assert.rejects(defaultReadCi({ repo: "o/r", pr: 1, headSha: "abc" }, { read: () => new Promise(() => {}), timeoutMs: 20 }), /timed out/);
});

// Runs `work` against a fake GitHub, so the real CI reader answers one CI case.
async function withScenarioGh(headSha, scenario, work) {
  useGhBridge(async (_command, args) => scenarioStub(args, headSha, scenario) ?? { code: 97, stdout: "", stderr: `unexpected gh args: ${args.join(" ")}` });
  return work();
}

for (const [name, status] of [["replaced", "complete"], ["unfinished", "incomplete"], ["failed", "failed"], ["unreadable", "incomplete"]]) {
  test(`replaced-run rule: ci-only resolves ${status} for the ${name} CI case`, async () => {
    const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: ci-only\n");
    try {
      const result = await withScenarioGh(headSha, CI_SCENARIOS[name], () => resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot }));
      assert.equal(result.status, status, result.reason);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

for (const [name, currentHeadCi] of [["replaced", "success"], ["unfinished", undefined], ["failed", undefined], ["unreadable", undefined]]) {
  test(`replaced-run rule: local currentHeadCi is ${currentHeadCi} for the ${name} CI case`, async () => {
    const { repoRoot, headSha } = await bareFixture("version: 1\nvalidation:\n  mode: local\n  fullCommand: 'true'\n");
    try {
      const result = await withScenarioGh(headSha, CI_SCENARIOS[name], () => resolveValidation(parseResolveValidationArgs(args(headSha, "full-repository", "pre_approval_gate")), { repoRoot }));
      assert.equal(result.artifact?.currentHeadCi, currentHeadCi, result.reason);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

const commit = (repoRoot, message) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", message, "--allow-empty"], { cwd: repoRoot });
const headOf = (repoRoot) => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

test("a default branch with no .devloops file resolves the ci-only default and completes on green CI", async () => {
  const { repoRoot } = await bareFixture("version: 1\n");
  try {
    execFileSync("git", ["rm", "-q", ".devloops"], { cwd: repoRoot });
    commit(repoRoot, "drop config");
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
    const headSha = headOf(repoRoot);
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "complete");
    assert.equal(result.artifact.authority, "ci-authoritative");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a checkout workflow.baseBranch pointing at its own branch never selects the trusted base", async () => {
  const { repoRoot } = await bareFixture("version: 1\n");
  try {
    const marker = path.join(repoRoot, "MARKER");
    await writeFile(path.join(repoRoot, ".devloops"), `version: 1\nworkflow:\n  baseBranch: pr-branch\nvalidation:\n  mode: local\n  fullCommand: touch ${marker}\n`);
    commit(repoRoot, "pr edit");
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/pr-branch"], { cwd: repoRoot });
    execFileSync("git", ["fetch", "-q", "origin"], { cwd: repoRoot });
    const headSha = headOf(repoRoot);
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "incomplete");
    assert.match(result.reason, /differs from the base branch/);
    await assert.rejects(readFile(marker), /ENOENT/);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a validation block in the .pi/dev-loop/defaults layer does not trip the base comparison", async () => {
  const { repoRoot } = await bareFixture("version: 1\n");
  try {
    await mkdir(path.join(repoRoot, ".pi", "dev-loop"), { recursive: true });
    await writeFile(path.join(repoRoot, ".pi", "dev-loop", "defaults.yaml"), "validation:\n  mode: local\n");
    execFileSync("git", ["add", ".pi"], { cwd: repoRoot });
    commit(repoRoot, "defaults layer");
    const headSha = headOf(repoRoot);
    const result = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "complete");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("defaultReadCi reads the runs before the rollup and reports a moved head without a rollup", async () => {
  for (const [liveHead, moved] of [["abc", false], ["def", true]]) {
    const calls = [];
    useGhBridge(async (_command, args) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify(args[0] === "pr" ? { headRefOid: liveHead, statusCheckRollup: [{ name: "ci" }] } : [{ workflow_runs: [] }]), stderr: "" };
    });
    const ci = await defaultReadCi({ repo: "o/r", pr: 7, headSha: "abc" });
    assert.deepEqual([ci.headSha, ci.rollup?.map((entry) => entry.name) ?? null], [liveHead, moved ? null : ["ci"]]);
    assert.deepEqual(calls.map((args) => args[0]), ["api", "pr"]);
    assert.match(calls[0].at(-1), /actions\/runs\?head_sha=abc/);
    assert.deepEqual(calls[1], ["pr", "view", "7", "--repo", "o/r", "--json", "headRefOid,statusCheckRollup"]);
  }
});

// Run draft_gate, optionally rewrite its artifact, then resolve pre_approval_gate.
async function secondGate(rewrite, firstProfile = "full-repository", secondProfile = "full-repository", secondTitle = "feat: x") {
  const readPrTitle = async () => "feat: x";
  const { repoRoot, headSha } = await fixture();
  try {
    const suite = (profile) => profile === "targeted" ? ["--suite", "test:scripts"] : [];
    const first = await resolveValidation(parseResolveValidationArgs([...args(headSha, firstProfile), ...suite(firstProfile)]), { repoRoot, readPrTitle });
    const file = path.join(repoRoot, first.artifactPath);
    if (rewrite) await writeFile(file, JSON.stringify(rewrite(first.artifact)));
    const second = await resolveValidation({ ...parseResolveValidationArgs([...args(headSha, secondProfile), ...suite(secondProfile)]), gate: "pre_approval_gate" }, { repoRoot, readPrTitle: async () => secondTitle, readCi: ciReader(headSha, "SUCCESS") });
    return { first, second };
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
}

test("an exact passing artifact from the other lifecycle gate is reused", async () => {
  const { first, second } = await secondGate();
  assert.equal(second.status, "complete");
  assert.equal(second.artifact.reusedFrom, "draft_gate");
  assert.equal(second.artifact.gate, "pre_approval_gate");
  assert.deepEqual(second.artifact.suites, first.artifact.suites);
});

test("a prior artifact for another head is not reused", async () => {
  const { second } = await secondGate((a) => ({ ...a, headSha: "0".repeat(40) }));
  assert.equal(second.status, "complete");
  assert.equal(second.artifact.reusedFrom, undefined);
});

test("a failed prior artifact is not reused and a real run happens", async () => {
  const { first, second } = await secondGate((a) => ({ ...a, ok: false, allPassed: false }));
  assert.equal(second.artifact.reusedFrom, undefined);
  assert.notEqual(second.artifact.generatedAt, first.artifact.generatedAt);
  assert.equal(second.status, "complete");
});

test("a prior artifact from a different profile is not reused", async () => {
  const { second } = await secondGate((a) => ({ ...a, profile: "targeted" }));
  assert.equal(second.status, "complete");
  assert.equal(second.artifact.reusedFrom, undefined);
});

test("a prior artifact under a different PR title is not reused", async () => {
  const { second } = await secondGate(null, "full-repository", "full-repository", "chore: x");
  assert.equal(second.status, "complete");
  assert.equal(second.artifact.reusedFrom, undefined);
});

test("a prior artifact without a prTitle is not reused", async () => {
  const { second } = await secondGate(({ prTitle: _t, ...a }) => a);
  assert.equal(second.artifact.reusedFrom, undefined);
});

test("reusing an artifact that already carries reusedFrom keeps the original gate", async () => {
  const { second } = await secondGate((a) => ({ ...a, reusedFrom: "original_gate" }));
  assert.equal(second.artifact.reusedFrom, "original_gate");
  assert.equal(second.artifact.gate, "pre_approval_gate");
});

test("top-level allPassed matches the artifact, and --jq is validated before any suite runs", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const out = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha)], { cwd: repoRoot });
    const result = JSON.parse(out.stdout);
    assert.equal(result.allPassed, true);
    assert.equal(result.allPassed, result.artifact.allPassed);
    const ok = await runNode(CLI, ["gate", "resolve-validation", ...args(headSha), "--jq", ".allPassed"], { cwd: repoRoot });
    assert.equal(ok.stdout.trim(), "true", ok.stderr);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
  // The default `verify` suite stays classifiable; its script writes a marker file.
  const markedFixture = async () => {
    const f = await fixture();
    const marker = path.join(f.repoRoot, "tmp", "marker.txt");
    await writeFile(path.join(f.repoRoot, "scripts", `verify.mjs`), `import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync(${JSON.stringify(path.dirname(marker))}, { recursive: true }); writeFileSync(${JSON.stringify(marker)}, "ran");`);
    execFileSync("git", ["add", "scripts"], { cwd: f.repoRoot });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "marker"], { cwd: f.repoRoot });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.repoRoot, encoding: "utf8" }).trim();
    return { ...f, head, marker };
  };
  const control = await markedFixture();
  try {
    const ok = await runNode(CLI, ["gate", "resolve-validation", ...args(control.head), "--jq", ".allPassed"], { cwd: control.repoRoot });
    assert.equal(ok.stdout.trim(), "true", ok.stderr);
    assert.equal(await readFile(control.marker, "utf8"), "ran");
  } finally { await rm(control.repoRoot, { recursive: true, force: true }); }
  const marked = await markedFixture();
  try {
    const { marker, head } = marked;
    const staleArtifact = path.join(marked.repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate: "draft_gate", headSha: head, tmpRoot: "tmp" }));
    await mkdir(path.dirname(staleArtifact), { recursive: true });
    await writeFile(staleArtifact, JSON.stringify({ allPassed: true }));
    const bad = await runNode(CLI, ["gate", "resolve-validation", ...args(head), "--jq", "{ok,allPassed}"], { cwd: marked.repoRoot });
    assert.equal(bad.code, 2);
    assert.ok(bad.stderr.includes("--jq (BASE-JQ-OUTPUT-GUARANTEE)"), bad.stderr);
    assert.equal(bad.stdout, "");
    await assert.rejects(readFile(marker, "utf8"));
    await assert.rejects(readFile(staleArtifact, "utf8"), /ENOENT/);
  } finally { await rm(marked.repoRoot, { recursive: true, force: true }); }
});

test("a prior artifact from a different toolchain is not reused", async () => {
  const { second } = await secondGate((a) => ({ ...a, toolchain: "bun@0.0.0" }));
  assert.equal(second.status, "complete");
  assert.equal(second.artifact.reusedFrom, undefined);
  assert.equal(second.artifact.toolchain, `bun@${bunVersion}`);
});

// A fixture whose verify script appends one line to a counter outside the tree per full run.
async function countingFixture(mode) {
  const f = await fixture();
  const counter = `${f.repoRoot}-runs.log`;
  await writeFile(path.join(f.repoRoot, "scripts", `verify.mjs`), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(counter)}, "run\\n");`);
  await writeFile(path.join(f.repoRoot, ".devloops"), `version: 1\nvalidation:\n  mode: ${mode}\n`);
  execFileSync("git", ["add", "scripts", ".devloops"], { cwd: f.repoRoot });
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "counting"], { cwd: f.repoRoot });
  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: f.repoRoot });
  execFileSync("git", ["fetch", "-q", "origin"], { cwd: f.repoRoot });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.repoRoot, encoding: "utf8" }).trim();
  const runs = async () => (await readFile(counter, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  return { ...f, headSha, runs };
}

test("both lifecycle gates at one head and profile share one validation identity and one local full run", async () => {
  const { repoRoot, headSha, runs } = await countingFixture("local");
  try {
    const readPrTitle = async () => "feat: x";
    const draft = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readPrTitle });
    const approval = await resolveValidation({ ...parseResolveValidationArgs(args(headSha)), gate: "pre_approval_gate" }, { repoRoot, readPrTitle, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(draft.status, "complete");
    assert.equal(approval.status, "complete");
    assert.equal(await runs(), 1);
    assert.equal(approval.artifact.reusedFrom, "draft_gate");
    for (const key of ["headSha", "profile", "toolchain"]) assert.equal(approval.artifact[key], draft.artifact[key]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); await rm(`${repoRoot}-runs.log`, { force: true }); }
});

test("green current-head CI resolves both gates with zero local full runs", async () => {
  const { repoRoot, headSha, runs } = await countingFixture("ci-only");
  try {
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      const result = await resolveValidation({ ...parseResolveValidationArgs(args(headSha)), gate }, { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.status, "complete");
      assert.equal(result.artifact.authority, "ci-authoritative");
      assert.deepEqual(result.artifact.suites, []);
    }
    assert.equal(await runs(), 0);
  } finally { await rm(repoRoot, { recursive: true, force: true }); await rm(`${repoRoot}-runs.log`, { force: true }); }
});

test("a prior passing artifact is not reused at another head", async () => {
  const { repoRoot, headSha, runs } = await countingFixture("local");
  try {
    const readPrTitle = async () => "feat: x";
    await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readPrTitle });
    git(repoRoot, "commit", "-q", "--allow-empty", "-m", "next head");
    const nextHead = headOf(repoRoot);
    // Put the prior passing artifact where the next head's draft_gate artifact lives, so the headSha comparison decides.
    const priorPath = path.resolve(repoRoot, buildValidationResultsPath({ ...parseResolveValidationArgs(args(headSha)), gate: "draft_gate" }));
    const nextPath = path.resolve(repoRoot, buildValidationResultsPath({ ...parseResolveValidationArgs(args(nextHead)), gate: "draft_gate" }));
    await mkdir(path.dirname(nextPath), { recursive: true });
    await writeFile(nextPath, await readFile(priorPath, "utf8"));
    const approval = await resolveValidation({ ...parseResolveValidationArgs(args(nextHead)), gate: "pre_approval_gate" }, { repoRoot, readPrTitle, readCi: ciReader(nextHead, "SUCCESS") });
    assert.equal(approval.artifact.reusedFrom, undefined);
    assert.equal(await runs(), 2);
  } finally { await rm(repoRoot, { recursive: true, force: true }); await rm(`${repoRoot}-runs.log`, { force: true }); }
});

// --profile auto: the resolver selects the profile and suites from the changed paths and the base paths.
const git = (repoRoot, ...a) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...a], { cwd: repoRoot });
const docsOnlyRules = (mode) => `version: 1\nvalidation:\n  mode: ${mode}\n  paths:\n    - match: "docs/**"\n      surface: docs\n      commands: [bun run test:docs]\n      gateSuites: [test:docs]\n`;

// Publishes a base with the docs rule, then commits `change` on top as the PR head.
async function autoFixture(change, mode = "local", prepare = async () => {}, rules = docsOnlyRules(mode)) {
  const f = await fixture();
  await prepare(f.repoRoot);
  await mkdir(path.join(f.repoRoot, "docs"));
  await writeFile(path.join(f.repoRoot, "docs", "old.md"), "old\n");
  await writeFile(path.join(f.repoRoot, ".devloops"), rules);
  git(f.repoRoot, "add", "docs");
  git(f.repoRoot, "commit", "-qam", "base paths");
  git(f.repoRoot, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(f.repoRoot, "fetch", "-q", "origin");
  await change(f.repoRoot);
  git(f.repoRoot, "add", "-A");
  git(f.repoRoot, "commit", "-q", "--allow-empty", "-m", "pr change");
  return { ...f, headSha: headOf(f.repoRoot) };
}

const autoArgs = (headSha) => args(headSha, "auto");

test("--profile auto runs the base-selected targeted suites for a matching change", async () => {
  const { repoRoot, headSha } = await autoFixture((r) => writeFile(path.join(r, "docs", "new.md"), "n\n"));
  try {
    const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot });
    assert.equal(result.status, "complete");
    assert.equal(result.profile, "targeted");
    assert.equal(result.artifact.profile, "targeted");
    assert.deepEqual(result.artifact.suites.map((s) => s.command), ["bun run test:docs"]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

for (const [name, change] of [
  ["a mixed change with an unmatched path", async (r) => { await writeFile(path.join(r, "docs", "new.md"), "n\n"); await writeFile(path.join(r, "other.txt"), "x\n"); }],
  ["an unmatched path", (r) => writeFile(path.join(r, "other.txt"), "x\n")],
  ["a deleted path", (r) => rm(path.join(r, "docs", "old.md"))],
]) {
  test(`--profile auto with ${name} runs the full-repository profile`, async () => {
    const { repoRoot, headSha } = await autoFixture(change);
    try {
      const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot });
      assert.equal(result.status, "complete");
      assert.equal(result.profile, "full-repository");
      assert.deepEqual(result.artifact.suites.map((s) => s.name), ["verify"]);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

test("--profile auto with a matched path whose rule has no gate suite runs the full-repository profile", async () => {
  const rules = `${docsOnlyRules("local")}    - match: "src/**"\n      surface: src\n      commands: [echo lint]\n`;
  const { repoRoot, headSha } = await autoFixture(async (r) => {
    await mkdir(path.join(r, "src"));
    await writeFile(path.join(r, "src", "a.ts"), "a\n");
    await writeFile(path.join(r, "docs", "new.md"), "n\n");
  }, "local", async () => {}, rules);
  try {
    const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot });
    assert.equal(result.status, "complete");
    assert.equal(result.profile, "full-repository");
    assert.deepEqual(result.artifact.suites.map((s) => s.name), ["verify"]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--profile auto in local mode with a gate suite that classifies as full-repository runs the full-repository profile", async () => {
  const rules = `${docsOnlyRules("local")}    - match: "src/**"\n      surface: src\n      commands: [bun run test]\n`;
  const { repoRoot, headSha } = await autoFixture(async (r) => {
    await mkdir(path.join(r, "src"));
    await writeFile(path.join(r, "src", "a.ts"), "a\n");
  }, "local", async () => {}, rules);
  try {
    const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot });
    assert.equal(result.status, "complete");
    assert.equal(result.profile, "full-repository");
    assert.equal(result.artifact.profile, "full-repository");
    assert.deepEqual(result.artifact.suites.map((s) => s.name), ["verify"]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--profile auto with a --suite is refused at parse time", () => {
  assert.throws(() => parseResolveValidationArgs([...autoArgs("a".repeat(40)), "--suite", "test:docs"]), /--profile auto takes no --suite/);
});

test("--profile auto in ci-only mode records the selected profile and runs no suite", async () => {
  const counter = (r) => `${r}-runs.log`;
  // The base counts every run of the docs suite and of verify; the PR changes only docs/new.md.
  const { repoRoot, headSha } = await autoFixture((r) => writeFile(path.join(r, "docs", "new.md"), "n\n"), "ci-only", async (r) => {
    for (const script of ["docs/validate-decision-records", "verify"]) {
      await writeFile(path.join(r, "scripts", `${script}.mjs`), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(counter(r))}, "run\\n");`);
    }
  });
  try {
    const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "complete");
    assert.equal(result.artifact.profile, "targeted");
    assert.deepEqual(result.artifact.suites, []);
    assert.equal(await readFile(counter(repoRoot), "utf8").catch(() => ""), "");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

// A counting verify script: one line appended outside the tree per local full run.
const countVerify = (r) => writeFile(path.join(r, "scripts", `verify.mjs`), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(`${r}-runs.log`)}, "run\\n");`);

test("--profile auto at one head runs the suite once across both lifecycle gates", async () => {
  const { repoRoot, headSha } = await autoFixture(async (r) => { await countVerify(r); await writeFile(path.join(r, "other.txt"), "x\n"); });
  try {
    const readPrTitle = async () => "feat: x";
    const draft = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot, readPrTitle });
    const approval = await resolveValidation({ ...parseResolveValidationArgs(autoArgs(headSha)), gate: "pre_approval_gate" }, { repoRoot, readPrTitle, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(draft.status, "complete");
    assert.equal(approval.status, "complete");
    assert.equal((await readFile(`${repoRoot}-runs.log`, "utf8")).split("\n").filter(Boolean).length, 1);
    assert.equal(approval.artifact.reusedFrom, "draft_gate");
  } finally { await rm(repoRoot, { recursive: true, force: true }); await rm(`${repoRoot}-runs.log`, { force: true }); }
});

for (const [name, change] of [
  ["an empty diff", async () => {}],
  ["a rename (a deleted path under --no-renames)", async (r) => git(r, "mv", "docs/old.md", "docs/renamed.md")],
  ["an unresolvable diff (no merge base with origin/HEAD)", async (r) => git(r, "checkout", "-q", "--orphan", "orphan")],
]) {
  test(`--profile auto with ${name} runs the full-repository profile, never incomplete`, async () => {
    const { repoRoot, headSha } = await autoFixture(change);
    try {
      const result = await resolveValidation(parseResolveValidationArgs(autoArgs(headSha)), { repoRoot });
      assert.equal(result.status, "complete");
      assert.equal(result.profile, "full-repository");
      assert.deepEqual(result.artifact.suites.map((s) => s.name), ["verify"]);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}

// ── --base <branch> ─────────────────────────────────────────────────────────

// Publish `integration/v2` with one commit on top of the fixture head, then give main a newer commit.
async function integrationFixture() {
  const { repoRoot, headSha: forkSha } = await fixture();
  await writeFile(path.join(repoRoot, "scripts", "passing.mjs"), "console.log('integration')");
  commit(repoRoot, "integration commit");
  const headSha = headOf(repoRoot);
  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/integration/v2"], { cwd: repoRoot });
  execFileSync("git", ["checkout", "-q", "--detach", forkSha], { cwd: repoRoot });
  await writeFile(path.join(repoRoot, "main-only.txt"), "main\n");
  execFileSync("git", ["add", "main-only.txt"], { cwd: repoRoot });
  commit(repoRoot, "newer main commit");
  execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
  execFileSync("git", ["checkout", "-q", "--detach", headSha], { cwd: repoRoot });
  return { repoRoot, headSha };
}
const preApproval = (headSha, extra = []) => parseResolveValidationArgs([...args(headSha, "targeted", "pre_approval_gate"), "--suite", "test:scripts", ...extra]);

test("--base completes for a head that contains that base and lacks commits of main", async () => {
  const { repoRoot, headSha } = await integrationFixture();
  try {
    assert.equal((await resolveValidation(preApproval(headSha), { repoRoot })).status, "incomplete");
    assert.equal((await resolveValidation(preApproval(headSha, ["--base", "integration/v2"]), { repoRoot, readCi: ciReader(headSha, "SUCCESS") })).status, "complete");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--base stays incomplete for a head that lacks commits of that base, also when it contains main", async () => {
  const { repoRoot } = await integrationFixture();
  try {
    execFileSync("git", ["checkout", "-q", "--detach", "origin/main"], { cwd: repoRoot });
    for (const base of ["integration/v2", "origin/integration/v2"]) {
      const result = await resolveValidation(preApproval(headOf(repoRoot), [`--base=${base}`]), { repoRoot });
      assert.equal(result.status, "incomplete", base);
      assert.match(result.reason, /^base_stale_integrate_first: head [0-9a-f]{40} does not contain origin\/integration\/v2/, base);
    }
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--base selects suites from the changed paths against that base, not against main", async () => {
  const rules = `version: 1\nvalidation:\n  mode: local\n  paths:\n    - match: "a/**"\n      surface: a\n      commands: [bun run test:docs]\n      gateSuites: [test:docs]\n    - match: "b/**"\n      surface: b\n      commands: [bun run test:scripts]\n      gateSuites: [test:scripts]\n`;
  const { repoRoot } = await fixture();
  try {
    await writeFile(path.join(repoRoot, ".devloops"), rules);
    commit(repoRoot, "rules");
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/main"], { cwd: repoRoot });
    const change = async (dir) => {
      await mkdir(path.join(repoRoot, dir));
      await writeFile(path.join(repoRoot, dir, "file.txt"), dir);
      execFileSync("git", ["add", dir], { cwd: repoRoot });
      commit(repoRoot, dir);
    };
    // `a/` is on integration/v2 and not on main; the PR head adds `b/`.
    await change("a");
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/integration/v2"], { cwd: repoRoot });
    await change("b");
    const headSha = headOf(repoRoot);
    const suites = async (extra) => (await resolveValidation(parseResolveValidationArgs([...args(headSha, "auto"), ...extra]), { repoRoot })).artifact.suites.map((s) => s.name);
    assert.deepEqual(await suites(["--base", "integration/v2"]), ["test:scripts"]);
    assert.deepEqual(await suites([]), ["test:docs", "test:scripts"]);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--base set to the default branch gives the same result as no --base, at a current and at a stale head", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const outcome = async (extra) => {
      const { status, allPassed, profile, reason } = await resolveValidation(preApproval(headSha, extra), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
      return { status, allPassed, profile, reason };
    };
    const current = await outcome([]);
    assert.equal(current.status, "complete");
    assert.deepEqual(await outcome(["--base", "main"]), current);
    advanceOrigin(repoRoot);
    const stale = await outcome([]);
    assert.equal(stale.status, "incomplete");
    assert.deepEqual(await outcome(["--base", "main"]), stale);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--base is repeated in the trusted-base recovery command and an unreachable origin gives the same result for --base main", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    execFileSync("git", ["remote", "set-url", "origin", path.join(repoRoot, "no-such-remote.git")], { cwd: repoRoot });
    const outcome = async (extra) => {
      const { status, reason } = await resolveValidation(preApproval(headSha, extra), { repoRoot });
      return { status, reason };
    };
    assert.deepEqual(await outcome(["--base", "main"]), await outcome([]));
    const options = preApproval(headSha, ["--base", "integration/v2"]);
    const result = await resolveValidation(options, { repoRoot });
    const argv = execFileSync("sh", ["-c", `printf '%s\\0' ${result.recovery.split(" resolve-validation ")[1]}`], { encoding: "utf8" }).split("\0").filter(Boolean);
    assert.equal(argv[argv.indexOf("--base") + 1], "integration/v2");
    assert.deepEqual(parseResolveValidationArgs(argv), options);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("--base that is not on origin gives the same result as no --base at pre_approval_gate", async () => {
  const { repoRoot, headSha } = await fixture();
  try {
    const result = await resolveValidation(preApproval(headSha, ["--base", "no-such-branch"]), { repoRoot, readCi: ciReader(headSha, "SUCCESS") });
    assert.equal(result.status, "complete", result.reason);
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

test("a draft_gate run with --base names that base in the stale-head note", async () => {
  const base = "version: 1\nvalidation:\n  mode: local\n  fullCommand: echo base-ran\n";
  const { repoRoot, headSha: forkSha } = await bareFixture(base);
  try {
    await writeFile(path.join(repoRoot, "unrelated.txt"), "x");
    execFileSync("git", ["add", "unrelated.txt"], { cwd: repoRoot });
    commit(repoRoot, "integration moves on");
    execFileSync("git", ["push", "-q", "origin", "HEAD:refs/heads/integration/v2"], { cwd: repoRoot });
    execFileSync("git", ["reset", "-q", "--hard", forkSha], { cwd: repoRoot });
    await writeFile(path.join(repoRoot, ".devloops"), base.replace("echo base-ran", "echo pr-edit"));
    commit(repoRoot, "pr edit");
    const result = await resolveValidation(parseResolveValidationArgs([...args(headOf(repoRoot)), "--base", "integration/v2"]), { repoRoot });
    assert.match(result.reason, /read from the default branch \(origin\/HEAD\): a config-source change.*The head is also stale: base_stale_integrate_first.*origin\/integration\/v2/s);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(`${repoRoot}-origin.git`, { recursive: true, force: true });
  }
});

test("--base refuses a missing, repeated or invalid branch name and accepts any origin branch name", () => {
  const rest = args("a".repeat(40));
  for (const extra of [["--base"], ["--base="], ["--base", "-x"], ["--base", "HEAD"], ["--base", "a..b"], ["--base", "a b"], ["--base", "a~1"], ["--base", "a", "--base", "b"], ["--base", "origin/HEAD"], ["--base", "origin/"]]) {
    assert.throws(() => parseResolveValidationArgs([...rest, ...extra]), /--base/, extra.join(" "));
  }
  for (const base of ["integration/v2", "origin/integration/v2"]) {
    assert.equal(parseResolveValidationArgs([...rest, "--base", base]).base, "integration/v2", base);
  }
  assert.equal(parseResolveValidationArgs([...rest, "--base", "release+1"]).base, "release+1");
});

test("local pre_approval_gate records currentHeadCi only for green CI at the head and never changes the local result", async () => {
  const readPrTitle = async () => "feat: x";
  const { repoRoot, headSha } = await fixture();
  try {
    const approval = (readCi, sha = headSha) => resolveValidation(parseResolveValidationArgs(args(sha, "full-repository", "pre_approval_gate")), { repoRoot, readPrTitle, readCi });
    const file = (result) => readFile(path.join(repoRoot, result.artifactPath), "utf8");
    const expectAbsent = async (readCi, label) => {
      const result = await approval(readCi);
      assert.equal(result.status, "complete", label);
      assert.equal(result.ok, true, label);
      assert.equal("currentHeadCi" in result.artifact, false, label);
      assert.equal("currentHeadCi" in JSON.parse(await file(result)), false, label);
    };

    // success, then an unchanged rerun keeps the file byte-identical
    const green = await approval(ciReader(headSha, "SUCCESS"));
    assert.equal(green.status, "complete");
    assert.equal(green.artifact.currentHeadCi, "success");
    const first = await file(green);
    assert.equal(JSON.parse(first).currentHeadCi, "success");
    await approval(ciReader(headSha, "SUCCESS"));
    assert.equal(await file(green), first);

    await expectAbsent(async () => ({ headSha, rollup: [{ name: "ci", status: "IN_PROGRESS", conclusion: "" }] }), "pending");
    await expectAbsent(ciReader(headSha, "FAILURE"), "red");
    await expectAbsent(ciReader("b".repeat(40), "SUCCESS"), "wrong head");
    await expectAbsent(ciReader(headSha, "SKIPPED"), "only skipped checks");
    await expectAbsent(async () => ({ headSha, rollup: [
      { name: "gate-evidence-runner", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "ci", status: "COMPLETED", conclusion: "SKIPPED" },
    ] }), "only a loop-derived success");
    let reads = 0;
    await expectAbsent(async () => { reads++; throw new Error("gh down"); }, "two failed reads");
    assert.equal(reads, 2);
    reads = 0;
    const retried = await approval(async () => {
      if (++reads === 1) throw new Error("gh timed out");
      return ciReader(headSha, "SUCCESS")();
    });
    assert.equal(reads, 2);
    assert.equal(retried.artifact.currentHeadCi, "success");

    // a reused artifact with an old value
    await rm(path.join(repoRoot, green.artifactPath));
    reads = 0;
    const draft = await resolveValidation(parseResolveValidationArgs(args(headSha)), { repoRoot, readPrTitle, readCi: async () => { reads++; return ciReader(headSha, "SUCCESS")(); } });
    assert.equal(reads, 0, "draft_gate reads no CI");
    await writeFile(path.join(repoRoot, draft.artifactPath), JSON.stringify({ ...draft.artifact, currentHeadCi: "success" }));
    const reused = await approval(ciReader(headSha, "FAILURE"));
    assert.equal(reused.artifact.reusedFrom, "draft_gate");
    assert.equal("currentHeadCi" in reused.artifact, false);

    // a failing local suite with green CI
    await writeFile(path.join(repoRoot, "scripts", `verify.mjs`), "process.exit(2);\n");
    commit(repoRoot, "failing verifier");
    const failingHead = headOf(repoRoot);
    const failed = await approval(ciReader(failingHead, "SUCCESS"), failingHead);
    assert.equal(failed.status, "failed");
    assert.equal(failed.ok, false);
    assert.equal(failed.artifact.allPassed, false);
    assert.equal(failed.artifact.currentHeadCi, "success");
  } finally { await rm(repoRoot, { recursive: true, force: true }); }
});

// The present answer and recovery of `gate resolve-validation` per tree state. A recovery is part of
// the `reason` text; the separate `recovery` field stays unset for these states.
const artifactOf = (repoRoot, headSha, gate) => path.join(repoRoot, buildValidationResultsPath({ repo: "owner/repo", pr: 1, gate, headSha, tmpRoot: "tmp" }));
const writeUnreadable = async (file) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, "{not json"); };
const accepted = { ok: true, status: "complete", reason: /^$/ };
const refused = (reason) => ({ ok: false, status: "incomplete", reason });

for (const [name, arrange, expected, pinned] of [
  ["a clean tree", async () => {}, accepted],
  ["untracked files", (repoRoot) => writeFile(path.join(repoRoot, "stray.txt"), "x\n"), refused(/^validation requires a clean worktree at the requested head$/)],
  ["a stale base", advanceOrigin, refused(/^base_stale_integrate_first: head [0-9a-f]{40} does not contain origin\/main; newer commits: [0-9a-f]+ newer base commit\..*Merge origin\/main into the branch via scripts\/loop\/resolve-pr-conflicts\.mjs\. Never rebase a pushed branch\. Never force-push\./s)],
  ["another toolchain", async () => {}, refused(new RegExp(`^installed bun@${bunVersion.replaceAll(".", "\\.")} differs from bun@0\\.0\\.0$`)), "0.0.0"],
  ["an unreadable artifact of this gate", (repoRoot, headSha) => writeUnreadable(artifactOf(repoRoot, headSha, "pre_approval_gate")), accepted],
  ["an unreadable artifact of the other gate", (repoRoot, headSha) => writeUnreadable(artifactOf(repoRoot, headSha, "draft_gate")), accepted],
]) {
  test(`recorded answer for ${name}`, async () => {
    const { repoRoot, headSha } = await fixture({}, pinned);
    try {
      await arrange(repoRoot, headSha);
      const options = parseResolveValidationArgs(args(headSha, "full-repository", "pre_approval_gate"));
      const result = await resolveValidation(options, { repoRoot, readPrTitle: async () => "feat: x", readCi: ciReader(headSha, "SUCCESS") });
      assert.equal(result.ok, expected.ok, result.reason);
      assert.equal(result.status, expected.status);
      assert.match(result.reason ?? "", expected.reason);
      assert.equal(result.recovery, undefined);
      assert.equal(result.artifact?.reusedFrom, undefined);
      const written = JSON.parse(await readFile(path.join(repoRoot, result.artifactPath), "utf8"));
      assert.equal(written.allPassed, expected.ok);
    } finally { await rm(repoRoot, { recursive: true, force: true }); }
  });
}
