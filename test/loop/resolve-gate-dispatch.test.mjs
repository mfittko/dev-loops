import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { buildLightTrackQuestion, extractYesLightTrack, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";

import { parseSeverities, run as runDispatchIn } from "../../scripts/loop/resolve-gate-dispatch.mjs";

const SCRIPT = fileURLToPath(
  new URL("../../scripts/loop/resolve-gate-dispatch.mjs", import.meta.url)
);

/** Minimal isolated git fixture with a light-mode-enabled `.devloops`, one
 * base commit, and a caller-supplied head commit — mirrors the fixture
 * pattern already used by test/loop/check-adr-tripwire.test.mjs. */
async function makeFixture({ devloops, headFiles, baseFiles = {} }) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "resolve-gate-dispatch-"));
  const fixture = path.join(tmp, "repo");
  await mkdir(fixture, { recursive: true });
  execSync(
    "git init -q -b main && git config user.email t@t && git config user.name t",
    { cwd: fixture, stdio: "ignore" },
  );
  await writeFile(path.join(fixture, ".devloops"), devloops);
  await writeFile(path.join(fixture, "base.md"), "base\n");
  for (const [relPath, content] of Object.entries(baseFiles)) {
    await mkdir(path.dirname(path.join(fixture, relPath)), { recursive: true });
    await writeFile(path.join(fixture, relPath), content);
  }
  execSync("git add . && git commit -qm base && git branch base", { cwd: fixture, stdio: "ignore" });
  for (const [relPath, content] of Object.entries(headFiles)) {
    const abs = path.join(fixture, relPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  execSync("git add . && git commit -qm head", { cwd: fixture, stdio: "ignore" });
  return { tmp, fixture };
}

function runDispatch(fixture, gate = "draft") {
  const out = execFileSync(
    (Bun.which("node") ?? "node"),
    [SCRIPT, "--gate", gate, "--base", "base", "--head", "HEAD"],
    { cwd: fixture, encoding: "utf8" },
  );
  return JSON.parse(out.trim());
}

const LIGHT_DEVLOOPS = "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 5\n    maxLines: 100\n";

test("parseSeverities trims and drops empty entries", () => {
  assert.deepEqual(parseSeverities("a, ,b"), ["a", "b"]);
});

test("parseSeverities returns [] for an empty string", () => {
  assert.deepEqual(parseSeverities(""), []);
});

test("parseSeverities returns undefined for null/undefined", () => {
  assert.equal(parseSeverities(undefined), undefined);
  assert.equal(parseSeverities(null), undefined);
});

// Regression: fail-CLOSED. When scope detection fails (scope.ok===false), the
// gate must route to full_fanout/scope_detection_failed, never collapse to
// inline. A bad --base ref makes the git diff inside detectScope fail offline.
test("scope.ok===false routes to full_fanout, never inline", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "note\n" } });
  try {
    const out = execFileSync(
      (Bun.which("node") ?? "node"),
      [SCRIPT, "--gate", "draft", "--base", "nonexistent-ref-xyz-please"],
      { cwd: fixture, encoding: "utf8" }
    );
    const result = JSON.parse(out.trim());
    assert.equal(result.ok, true);
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "scope_detection_failed");
    assert.equal(result.threshold, null);
    assert.equal(result.scope.ok, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// End-to-end (#1984): the new GATE-EXEC-PROPORTIONALITY floors, wired through
// the real CLI against a real git fixture — not just the pure-function unit
// tests in packages/core/test/config.test.mjs.
// ---------------------------------------------------------------------------

test("a genuinely trivial, non-risk, passing-size diff under the cap resolves inline", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    headFiles: { "docs/note.md": "A trivial docs change.\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.equal(result.mode, "inline");
    assert.equal(result.reason, "under_threshold");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a diff touching a risk path forces full_fanout even though it is tiny and under the size cap", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    headFiles: { "scripts/loop/some-gate-helper.mjs": "export const x = 1;\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "risk_path_touch");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

const releaseManifest = (version, over = {}) => `${JSON.stringify({ name: "x", version, scripts: { test: "t" }, dependencies: { "@dev-loops/core": `^${version}` }, ...over }, null, 2)}\n`;
const RELEASE_BASE = { "package.json": releaseManifest("1.0.0"), "packages/core/package.json": releaseManifest("1.0.0") };

test("a version-only release diff resolves inline, and a manifest that also changes scripts resolves risk_path_touch", async () => {
  const release = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    baseFiles: RELEASE_BASE,
    headFiles: { "package.json": releaseManifest("1.1.0"), "packages/core/package.json": releaseManifest("1.1.0") },
  });
  const scripts = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    baseFiles: RELEASE_BASE,
    headFiles: { "package.json": releaseManifest("1.1.0"), "packages/core/package.json": releaseManifest("1.1.0", { scripts: { test: "changed" } }) },
  });
  try {
    const exempt = runDispatch(release.fixture);
    assert.equal(exempt.mode, "inline");
    assert.equal(exempt.reason, "under_threshold");
    assert.equal(exempt.floors.riskPath, false);
    const touched = runDispatch(scripts.fixture);
    assert.equal(touched.mode, "full_fanout");
    assert.equal(touched.reason, "risk_path_touch");
  } finally {
    await rm(release.tmp, { recursive: true, force: true });
    await rm(scripts.tmp, { recursive: true, force: true });
  }
});

test("resolveGateDispatchMode without versionOnlyManifests returns risk_path_touch for the version-only release files", async () => {
  const { loadDevLoopConfig, resolveGateDispatchMode } = await import("@dev-loops/core/config");
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "x\n" } });
  try {
    const { config } = await loadDevLoopConfig({ repoRoot: fixture });
    const facts = { changedFiles: ["package.json", "packages/core/package.json"], sizeOutcome: { outcome: "pass", wholeLogicLoc: 0, tierLogicLoc: { t1: 0 } } };
    assert.equal(resolveGateDispatchMode(config, "draft", facts).reason, "risk_path_touch");
    assert.equal(resolveGateDispatchMode(config, "draft", { ...facts, versionOnlyManifests: facts.changedFiles }).mode, "inline");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("the emitted plan carries angles + groups + floors (GATE-EXEC-PROPORTIONALITY, gate-coordinator-owned deterministic plan)", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    headFiles: { "docs/note.md": "A trivial docs change.\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.equal(result.mode, "inline");
    assert.ok(Array.isArray(result.angles));
    assert.ok(Array.isArray(result.groups));
    assert.equal(typeof result.floors, "object");
    assert.equal(result.floors.riskPath, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a risk-path touch forces full_fanout while preserving the configured tier's angle set", async () => {
  const devloops = `${LIGHT_DEVLOOPS}gates:\n  draft:\n    tiers:\n      - name: docs\n        match:\n          kinds: [docs]\n        angles: [link-check]\n`;
  // Non-risky control: a docs diff OUTSIDE any risk path matches the "docs"
  // tier and gets its REDUCED angle set (mandatory pr-description + docs).
  const control = await makeFixture({ devloops, headFiles: { "docs/note.md": "A tiny doc.\n" } });
  // Risky case: the SAME docs-classified diff, but under scripts/**/*gate* —
  // matches the same tier by kind, yet also trips the risk-path floor.
  const risky = await makeFixture({ devloops, headFiles: { "scripts/loop/gate-note.md": "A tiny doc.\n" } });
  try {
    // Non-risky, under-cap, tier-matched diff: no floor fires, so mode may be
    // "inline" (nothing fires) — only the ANGLE SET (the tier's reduced set)
    // matters for this comparison, not the mode.
    const controlResult = runDispatch(control.fixture);
    const riskyResult = runDispatch(risky.fixture);
    assert.equal(riskyResult.mode, "full_fanout");
    assert.equal(riskyResult.reason, "risk_path_touch");
    // The floor changes dispatch mode, not selection: both diffs keep the
    // mandatory-complete tier set.
    assert.deepEqual(new Set(riskyResult.angles), new Set(controlResult.angles));
  } finally {
    await rm(control.tmp, { recursive: true, force: true });
    await rm(risky.tmp, { recursive: true, force: true });
  }
});

// KNOWN, bounded range asymmetry (resolve-gate-dispatch.mjs's own doc
// comment): risk-path/scope facts read the two-dot `base..head` diff while
// the size-budget outcome reads the shared three-dot `base...head` merge-base
// diff. When `base` has moved forward independently of `head`, the two
// ranges genuinely describe different diffs. This must never crash or emit a
// self-contradictory result — the tool still returns ONE coherent decision
// even when its own two internal reads disagree on the underlying diff.
test("a diverged base (base advanced independently of head) still resolves one coherent, non-crashing plan", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: LIGHT_DEVLOOPS,
    headFiles: { "docs/note.md": "A trivial docs change.\n" },
  });
  try {
    // Advance `base` past its original position with an UNRELATED commit —
    // the two-dot base..head diff now also reflects base's own drift
    // reversed, while the three-dot base...head (size-budget) diff does not.
    execSync("git checkout -q base", { cwd: fixture, stdio: "ignore" });
    await mkdir(path.join(fixture, "unrelated"), { recursive: true });
    await writeFile(path.join(fixture, "unrelated", "extra.md"), "unrelated base-only content\n");
    execSync("git add . && git commit -qm 'base drifts forward'", { cwd: fixture, stdio: "ignore" });
    execSync("git checkout -q -", { cwd: fixture, stdio: "ignore" }); // back to head's commit

    const result = runDispatch(fixture);
    assert.equal(result.ok, true);
    assert.ok(["inline", "full_fanout"].includes(result.mode));
    assert.equal(typeof result.reason, "string");
    assert.ok(Array.isArray(result.angles) || result.angles === null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("over-cap still short-circuits to over_threshold before the new floors are consulted", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 1\n    maxLines: 1\n",
    headFiles: { "src/note.mjs": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "over_threshold");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// Changeset fragments are skipped from the light-mode scope count, never from
// the risk-path floor.
const MICRO_DEVLOOPS = "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 40\n";

test("a source + test + changeset fragment diff resolves inline under maxFiles 2", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: MICRO_DEVLOOPS,
    headFiles: { "src/util.mjs": "export const x = 1;\n", "test/util.test.mjs": "import './x';\n", "changes/1-util.md": "---\nbump: patch\n---\nFix.\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.deepEqual([result.scope.filesChanged, result.mode, result.reason], [2, "inline", "under_threshold"]);
    assert.equal(result.floors.sizeOutcome, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a risk-path file plus a changeset fragment still forces full_fanout", async () => {
  const { tmp, fixture } = await makeFixture({
    devloops: MICRO_DEVLOOPS,
    headFiles: { "docs/decisions/x.md": "# x\n", "changes/1-x.md": "Fix.\n" },
  });
  try {
    const result = runDispatch(fixture);
    assert.deepEqual([result.scope.filesChanged, result.mode, result.reason], [1, "full_fanout", "risk_path_touch"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("diff-class tier matching reads the raw diff, not the light-mode counted scope", async () => {
  const devloops = `${LIGHT_DEVLOOPS}gates:\n  draft:\n    tiers:\n      - name: docs\n        match:\n          kinds: [docs]\n          maxLines: 5\n        angles: [link-check]\n`;
  const control = await makeFixture({ devloops, headFiles: { "docs/note.md": "A tiny doc.\n" } });
  // Counted scope is 1 line (under the tier cap); the raw diff is 11 lines.
  const mixed = await makeFixture({ devloops, headFiles: { "docs/note.md": "A tiny doc.\n", "changes/1-x.md": "x\n".repeat(10) } });
  try {
    const controlResult = runDispatch(control.fixture);
    const mixedResult = runDispatch(mixed.fixture);
    assert.deepEqual([mixedResult.scope.linesChanged, mixedResult.scope.rawLinesChanged], [1, 11]);
    assert.notDeepEqual(new Set(mixedResult.angles), new Set(controlResult.angles));
  } finally {
    await rm(control.tmp, { recursive: true, force: true });
    await rm(mixed.tmp, { recursive: true, force: true });
  }
});

test("the output carries no judge track fields", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "A trivial docs change.\n" } });
  try {
    const out = JSON.parse(execFileSync((Bun.which("node") ?? "node"), [SCRIPT, "--gate", "draft", "--base", "base", "--head", "HEAD"], { cwd: fixture, encoding: "utf8" }).trim());
    assert.equal("track" in out, false);
    assert.equal("trackReason" in out, false);
    assert.deepEqual(["mode", "reason", "angles", "groups", "floors"].filter((k) => !(k in out)), []);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("--base without --head leaves the size outcome unavailable and fails closed", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "A trivial docs change.\n" } });
  try {
    const out = JSON.parse(execFileSync((Bun.which("node") ?? "node"), [SCRIPT, "--gate", "draft", "--base", "base"], { cwd: fixture, encoding: "utf8" }).trim());
    assert.deepEqual([out.mode, out.reason], ["full_fanout", "size_outcome_unavailable"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("pure renames of source files into docs keep the source endpoint and count against maxFiles", async () => {
  const names = [1, 2, 3, 4, 5, 6];
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "x.txt": "x\n" } });
  try {
    for (const n of names) await writeFile(path.join(fixture, `s${n}.mjs`), `export const v${n} = ${n};\n`.repeat(3));
    execSync("git add . && git commit -qm src && git branch base2", { cwd: fixture, stdio: "ignore" });
    await mkdir(path.join(fixture, "docs"), { recursive: true });
    for (const n of names) execSync(`git mv s${n}.mjs docs/s${n}.md`, { cwd: fixture });
    execSync("git commit -qm rename", { cwd: fixture, stdio: "ignore" });
    const out = execFileSync((Bun.which("node") ?? "node"), [SCRIPT, "--gate", "draft", "--base", "base2", "--head", "HEAD"], { cwd: fixture, encoding: "utf8" });
    assert.equal(JSON.parse(out.trim()).reason, "over_threshold");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("an inline-severity escalation forces full fan-out", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "A trivial docs change.\n" } });
  try {
    const out = JSON.parse(execFileSync((Bun.which("node") ?? "node"),
      [SCRIPT, "--gate", "draft", "--base", "base", "--head", "HEAD", "--inline-severities", "high"],
      { cwd: fixture, encoding: "utf8" }).trim());
    assert.deepEqual([out.mode, out.reason], ["full_fanout", "escalated"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

/** Call run() in process with a stub runner for the live labels read; returns the parsed stdout and exit code. */
async function runLive(fixture, extraArgs, stub, env = process.env) {
  const cwd = process.cwd();
  const write = process.stdout.write;
  const errWrite = process.stderr.write;
  let out = "";
  let err = "";
  process.chdir(fixture);
  process.stdout.write = (chunk) => { out += chunk; return true; };
  process.stderr.write = (chunk) => { err += chunk; return true; };
  process.exitCode = undefined;
  try {
    await runDispatchIn(["--gate", "draft", "--base", "base", "--head", "HEAD", ...extraArgs], { run: stub, env });
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
    process.chdir(cwd);
  }
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  return { result: out.trim() ? JSON.parse(out.trim()) : null, exitCode, stderr: err };
}

const labelsStub = (labels) => async () => ({ code: 0, stdout: JSON.stringify({ labels }), stderr: "" });

for (const [title, stub, mode, reason, warning] of [
  ["a live gate:full label read via --repo and --pr resolves full_fanout for an under-threshold diff", labelsStub([{ name: "gate:full" }]), "full_fanout", "gate_full_label", false],
  ["a failed live label read resolves full_fanout and warns on stderr", async () => { throw Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" }); }, "full_fanout", "gate_full_label", true],
  ["a live read without gate:full keeps an under-threshold diff inline", labelsStub([]), "inline", "under_threshold", false],
]) {
  test(title, async () => {
    const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "A trivial docs change.\n" } });
    try {
      let calls = 0;
      const { result, stderr } = await runLive(fixture, ["--repo", "o/n", "--pr", "7"], async (...a) => { calls += 1; return stub(...a); });
      assert.deepEqual([result.mode, result.reason], [mode, reason]);
      assert.equal(calls, 1);
      if (warning) assert.match(stderr, /\[resolve-gate-dispatch\] warning: could not read PR labels to check for gate:full \(.*spawn gh ENOENT.*\); failing closed to full_fanout\./);
      else assert.equal(stderr, "");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

test("a lone --repo or --pr is a usage error", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "x\n" } });
  try {
    for (const args of [["--repo", "o/n"], ["--pr", "7"]]) {
      const { result, exitCode } = await runLive(fixture, args, labelsStub([]));
      assert.equal(result, null);
      assert.equal(exitCode, 1);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a non-numeric --pr and an empty --repo are usage errors", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "x\n" } });
  try {
    for (const args of [["--repo", "o/n", "--pr", "abc"], ["--repo", "", "--pr", "7"]]) {
      let calls = 0;
      const { result, exitCode, stderr } = await runLive(fixture, args, async () => { calls += 1; return { code: 0, stdout: "{}", stderr: "" }; });
      assert.equal(result, null);
      assert.equal(exitCode, 1);
      assert.match(stderr, /--pr|--repo/);
      assert.equal(calls, 0);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("a label flag naming gate:full skips the live read", async () => {
  const { tmp, fixture } = await makeFixture({ devloops: LIGHT_DEVLOOPS, headFiles: { "docs/note.md": "x\n" } });
  try {
    let calls = 0;
    const { result } = await runLive(fixture, ["--repo", "o/n", "--pr", "7", "--full-label"], async () => { calls += 1; return { code: 0, stdout: "{}", stderr: "" }; });
    assert.equal(result.mode, "full_fanout");
    assert.equal(calls, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// The operator's light-track grant (GATE-EXEC-PROPORTIONALITY): an over-threshold PR reads it lazily, and only with --repo and --pr.
// ---------------------------------------------------------------------------

const GRANT_OPTIONS = [{ label: "Yes", description: "Approve the light track" }, { label: "No", description: "Do not approve" }];
const NO_KEY_DIR = path.join(os.tmpdir(), `resolve-gate-dispatch-nokey-${process.pid}`);

/** Writes signed light-track grants into a fresh approval directory and returns the env the grant reader sees. */
function grantEnv(grants) {
  const root = mkdtempSync(path.join(os.tmpdir(), "resolve-gate-dispatch-grants-"));
  const dir = path.join(root, ".config", "dev-loops", "merge-approvals");
  mkdirSync(path.dirname(dir), { recursive: true });
  const env = { DEVLOOPS_APPROVAL_DIR: dir, DEVLOOPS_APPROVAL_TEST_MODE: "1" };
  for (const { targetType, pr, repo = "o/n", tamper = false } of grants) {
    const text = buildLightTrackQuestion({ repo, targetType, pr });
    const q = { question: text, header: "Light track", options: GRANT_OPTIONS, multiSelect: false };
    const { id } = writeApprovalRecord({ approval: extractYesLightTrack({ tool_input: { questions: [q] }, tool_response: { questions: [q], answers: { [text]: "Yes" } } }), session: "s1" }, { ...process.env, ...env });
    if (tamper) {
      const file = path.join(dir, `${id}.json`);
      writeFileSync(file, readFileSync(file, "utf8").replace("Yes", "Yes "));
    }
  }
  return { env, root };
}

const ref = (number, repo = "o/n") => ({ number, repository: { name: repo.split("/")[1], owner: { login: repo.split("/")[0] } } });
const LINKED_ISSUE = { body: "", closingIssuesReferences: [ref(42)], isCrossRepository: false };

/** A runner for the live label read and the PR facts read of the grant. */
function dispatchStub(facts, calls = []) {
  return async (_command, args) => {
    calls.push(args.join(" "));
    const fields = args[args.indexOf("--json") + 1];
    return { code: 0, stdout: JSON.stringify(fields === "labels" ? { labels: [] } : facts), stderr: "" };
  };
}

/** runLive with an injected env: only an injected env object redirects the approval directory (and only with the test flag). */
const runGranted = (fixture, env, stub, extraArgs = ["--repo", "o/n", "--pr", "7"]) => runLive(fixture, extraArgs, stub, { ...process.env, ...env });

const OVER_FILES = { "src/a.css": "a{}\n", "src/b.css": "b{}\n", "src/c.css": "c{}\n" };
const TWO_FILE_DEVLOOPS = "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 2\n    maxLines: 100\n";
const withFixture = async (headFiles, grants, fn) => {
  const { tmp, fixture } = await makeFixture({ devloops: TWO_FILE_DEVLOOPS, headFiles });
  const { root, env } = grantEnv(grants);
  try {
    await fn({ fixture, env });
  } finally {
    await rm(tmp, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
};

for (const [title, grants, facts, source] of [
  ["a verified grant on its one closing issue", [{ targetType: "issue", pr: 42 }], LINKED_ISSUE, "issue #42"],
  ["a verified grant on the PR itself with no linked issue", [{ targetType: "PR", pr: 7 }], { body: "", closingIssuesReferences: [], isCrossRepository: false }, "PR #7"],
  ["a verified grant on its issue after the deferral flow replaced Closes with Refs", [{ targetType: "issue", pr: 42 }], { body: "Refs #42 [slice: s2]", closingIssuesReferences: [], isCrossRepository: false }, "issue #42"],
]) {
  test(`an over-threshold PR that touches no floor dispatches inline with ${title}`, async () => {
    await withFixture(OVER_FILES, grants, async ({ fixture, env }) => {
      const { result } = await runGranted(fixture, env, dispatchStub(facts));
      assert.deepEqual([result.mode, result.reason, result.source], ["inline", "operator_light_track", source]);
      assert.deepEqual(result.lightTrack, { granted: true, source, recovery: null });
      assert.equal(result.floors.sizeCap, false);
    });
  });
}

for (const [title, facts, grants, recovery] of [
  ["no grant", LINKED_ISSUE, [{ targetType: "issue", pr: 99 }], /ask the light-track question for issue #42: "Approve light track for o\/n issue #42\?"/],
  ["a record that does not verify", LINKED_ISSUE, [{ targetType: "issue", pr: 42, tamper: true }], /ask the light-track question for issue #42/],
  ["a grant for another repo", LINKED_ISSUE, [{ targetType: "issue", pr: 42, repo: "x/y" }], /ask the light-track question for issue #42/],
  ["a grant for another PR", { body: "", closingIssuesReferences: [], isCrossRepository: false }, [{ targetType: "PR", pr: 8 }], /Approve light track for o\/n PR #7\?/],
  ["two linked issues and no grant on the PR", { body: "", closingIssuesReferences: [ref(42), ref(43)], isCrossRepository: false }, [{ targetType: "issue", pr: 42 }], /Approve light track for o\/n PR #7\?/],
  ["a closing reference to an issue in another repo", { body: "", closingIssuesReferences: [ref(42, "x/y")], isCrossRepository: false }, [{ targetType: "issue", pr: 42 }], /Approve light track for o\/n PR #7\?/],
  ["a fork PR", { ...LINKED_ISSUE, isCrossRepository: true }, [{ targetType: "issue", pr: 42 }], /fork PR takes the full gates/],
]) {
  test(`${title} dispatches full_fanout and the output names the recovery`, async () => {
    await withFixture(OVER_FILES, grants, async ({ fixture, env }) => {
      const { result } = await runGranted(fixture, env, dispatchStub(facts));
      assert.deepEqual([result.mode, result.reason, result.lightTrack.granted], ["full_fanout", "over_threshold", false]);
      assert.match(result.lightTrack.recovery, recovery);
    });
  });
}

test("a host without the key dispatches full_fanout and the output names the recovery", async () => {
  await withFixture(OVER_FILES, [], async ({ fixture }) => {
    const { result } = await runGranted(fixture, { DEVLOOPS_APPROVAL_DIR: NO_KEY_DIR, DEVLOOPS_APPROVAL_TEST_MODE: "1" }, dispatchStub(LINKED_ISSUE));
    assert.deepEqual([result.mode, result.reason, result.lightTrack.granted], ["full_fanout", "over_threshold", false]);
    assert.match(result.lightTrack.recovery, /holds no light-track key/);
  });
});

// An over-threshold PR that another floor stops keeps its over_threshold decision as today and reads no grant (the lifted predicate refuses), so the output never asks for a grant that cannot help.
for (const [floor, devloops, headFiles, reason, extraArgs] of [
  ["a risk path", TWO_FILE_DEVLOOPS, { ...OVER_FILES, "scripts/loop/some-gate-helper.mjs": "export const x = 1;\n" }, "over_threshold"],
  ["a config source", TWO_FILE_DEVLOOPS, { ...OVER_FILES, ".devloops": `${TWO_FILE_DEVLOOPS}# changed\n` }, "over_threshold"],
  ["an escalate size outcome", `${TWO_FILE_DEVLOOPS}gates:\n  size:\n    absoluteHardLoc: 1\n`, OVER_FILES, "over_threshold"],
  ["a block size outcome", `${TWO_FILE_DEVLOOPS}gates:\n  size:\n    tiers:\n      t1:\n        patterns:\n          - notes/readme.md\n        sliceHardLoc: 1000\n`, { ...OVER_FILES, "notes/readme.md": "x\n" }, "over_threshold"],
  ["a nonzero T1 slice", `${TWO_FILE_DEVLOOPS}gates:\n  size:\n    tiers:\n      t1:\n        patterns:\n          - src/b.css\n        sliceHardLoc: 1000\n`, OVER_FILES, "over_threshold"],
  ["an unclassified path", TWO_FILE_DEVLOOPS, { ...OVER_FILES, "weird/thing.xyz": "x\n" }, "over_threshold"],
  ["the gate:full label", TWO_FILE_DEVLOOPS, OVER_FILES, "gate_full_label", ["--repo", "o/n", "--pr", "7", "--full-label"]],
]) {
  test(`an over-threshold PR that touches ${floor} dispatches ${reason} and reads no grant`, async () => {
    const { tmp, fixture } = await makeFixture({ devloops, headFiles });
    const { root, env } = grantEnv([{ targetType: "issue", pr: 42 }]);
    const calls = [];
    try {
      const { result } = await runGranted(fixture, env, dispatchStub(LINKED_ISSUE, calls), extraArgs);
      assert.deepEqual([result.mode, result.reason, "lightTrack" in result], ["full_fanout", reason, false]);
      assert.deepEqual(calls.filter((c) => c.includes("closingIssuesReferences")), []);
    } finally {
      await rm(tmp, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("an under-threshold PR and an over-threshold run without --repo and --pr read no grant", async () => {
  const calls = [];
  await withFixture({ "src/a.css": "a{}\n" }, [{ targetType: "issue", pr: 42 }], async ({ fixture, env }) => {
    const { result } = await runGranted(fixture, env, dispatchStub(LINKED_ISSUE, calls));
    assert.deepEqual([result.mode, result.reason, "lightTrack" in result], ["inline", "under_threshold", false]);
  });
  await withFixture(OVER_FILES, [{ targetType: "issue", pr: 42 }], async ({ fixture, env }) => {
    const { result } = await runGranted(fixture, env, dispatchStub(LINKED_ISSUE, calls), []);
    assert.deepEqual([result.mode, result.reason, "lightTrack" in result], ["full_fanout", "over_threshold", false]);
  });
  assert.deepEqual(calls.filter((c) => c.includes("closingIssuesReferences")), []);
});
