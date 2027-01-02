import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { initGitFixture } from "../_helpers.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const cliPath = path.join(repoRoot, "scripts", "loop", "debt-remediate.mjs");

const uuid = (n) => `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`;

async function withInputFile(input, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "debt-remediate-contract-"));
  const inputPath = path.join(tmpDir, "signals.json");
  await writeFile(inputPath, JSON.stringify(input));
  try {
    return await fn(inputPath, tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function withRawFile(content, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "debt-remediate-raw-"));
  const inputPath = path.join(tmpDir, "signals.json");
  await writeFile(inputPath, content);
  try {
    return await fn(inputPath, tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function buildSignal(overrides = {}) {
  return {
    id: uuid(Math.floor(Math.random() * 10000)),
    sourceType: "pr_review_deep_persona",
    signalKind: "spaghetti_branching",
    location: { filePath: "src/auth/login.mjs" },
    severityHint: "high",
    timestamp: "2024-06-03T12:00:00Z",
    confidence: 0.9,
    ...overrides,
  };
}

function runCli(args) {
  return spawnSync((Bun.which("node") ?? "node"), [cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

test("debt-remediate help documents accepted flags and JSON contracts", () => {
  const result = runCli(["--help"]);

  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /Usage:\n  debt-remediate\.mjs --input <path>/);
  assert.match(result.stdout, /--input <path>\s+Path to a JSON file/);
  assert.match(result.stdout, /--repo <owner\/name>\s+Target repository/);
  assert.match(result.stdout, /--dry-run\s+Validate and report/);
});

test("debt-remediate missing --input exits with error", () => {
  const result = runCli([]);
  assert.equal(result.status, 1);
  const err = JSON.parse(result.stderr);
  assert.equal(err.ok, false);
  assert.match(err.error, /Missing required flag/);
});

test("debt-remediate invalid JSON input exits with error", async () => {
  await withRawFile("this is not json at all {{{", async (inputPath) => {
    const result = runCli(["--input", inputPath]);
    assert.equal(result.status, 1);
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert.match(err.error, /not valid JSON/);
  });
});

test("debt-remediate empty array exits with error", async () => {
  await withInputFile([], async (inputPath) => {
    const result = runCli(["--input", inputPath]);
    assert.equal(result.status, 1);
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert.match(err.error, /at least one/);
  });
});

test("debt-remediate invalid signal schema exits with validation errors", async () => {
  await withInputFile([{ id: "not-a-uuid" }], async (inputPath) => {
    const result = runCli(["--input", inputPath]);
    assert.equal(result.status, 1);
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert.match(err.error, /Signal validation failed/);
    assert.ok(Array.isArray(err.validationErrors));
  });
});

test("debt-remediate dry-run produces report without creating issues", async () => {
  const signals = [
    buildSignal({ id: uuid(1), location: { filePath: "src/auth/login.mjs" } }),
    buildSignal({ id: uuid(2), location: { filePath: "src/auth/login.mjs" } }),
  ];

  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--dry-run", "--repo", "test/test"]);
    assert.equal(result.status, 0);

    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.equal(report.signals, 2);
    // Two signals on one file cluster into one finding.
    assert.equal(report.findings, 1);
    assert.ok(report.summary.includes("2 signals → 1 findings"));
  });
});

test("debt-remediate report JSON shape is stable", async () => {
  const signals = [
    buildSignal({ id: uuid(1), location: { filePath: "src/lib/util.mjs" } }),
    buildSignal({ id: uuid(2), location: { filePath: "src/lib/util.mjs" } }),
  ];

  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--dry-run", "--repo", "test/test"]);
    assert.equal(result.status, 0);

    const report = JSON.parse(result.stdout);
    const topKeys = Object.keys(report).sort();
    assert.ok(topKeys.includes("ok"));
    assert.ok(topKeys.includes("dryRun"));
    assert.ok(topKeys.includes("repo"));
    assert.ok(topKeys.includes("signals"));
    assert.ok(topKeys.includes("findings"));
    assert.ok(topKeys.includes("remediationItems"));
    assert.ok(topKeys.includes("debtEpics"));
    assert.ok(topKeys.includes("deferred"));
    assert.ok(topKeys.includes("watching"));
    assert.ok(topKeys.includes("dismissed"));
    assert.ok(topKeys.includes("drafts"));
    assert.ok(topKeys.includes("summary"));
    assert.ok(Array.isArray(report.drafts));
  });
});

test("debt-remediate high-scoring same-file signals produce remediation_item", async () => {
  const signals = [
    buildSignal({ id: uuid(1), location: { filePath: "src/lib/util.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(2), location: { filePath: "src/lib/util.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(3), location: { filePath: "src/lib/util.mjs" }, severityHint: "critical" }),
  ];

  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--dry-run", "--repo", "test/test"]);
    assert.equal(result.status, 0);

    const report = JSON.parse(result.stdout);
    assert.ok(report.remediationItems >= 1, `Expected at least 1 remediation item, got ${report.remediationItems}`);
  });
});

test("debt-remediate multiple distinct findings produce multiple drafts in report", async () => {
  const signals = [
    buildSignal({ id: uuid(1), location: { filePath: "src/auth/login.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(2), location: { filePath: "src/auth/login.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(3), location: { filePath: "src/db/query.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(4), location: { filePath: "src/db/query.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(5), location: { filePath: "src/api/routes.mjs" }, severityHint: "critical" }),
    buildSignal({ id: uuid(6), location: { filePath: "src/api/routes.mjs" }, severityHint: "critical" }),
  ];

  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--dry-run", "--repo", "test/test"]);
    assert.equal(result.status, 0);

    const report = JSON.parse(result.stdout);
    assert.ok(report.remediationItems >= 1, `Expected at least 1 remediation item, got ${report.remediationItems}`);
    // Draft entries only exist for remediation_item outcomes, and a dry run writes none.
    assert.equal(report.drafts.length, report.remediationItems);
    for (const draft of report.drafts) {
      assert.ok(typeof draft.findingId === "string");
      assert.equal(draft.draftPath, null);
    }
    assert.equal(report.nextStep, undefined);
  });
});

test("debt-remediate writes one draft for each of two items, the same files on a rerun, and files nothing", async () => {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), "debt-remediate-drafts-")));
  try {
    initGitFixture(fixture, { commit: null });
    const signals = ["src/auth/login.mjs", "src/db/query.mjs"].flatMap((filePath, i) => [
      buildSignal({ id: uuid(2 * i + 1), location: { filePath }, severityHint: "critical" }),
      buildSignal({ id: uuid(2 * i + 2), location: { filePath }, severityHint: "critical" }),
    ]);
    // A gh that fails proves that the run reads and writes nothing on GitHub.
    await writeFile(path.join(fixture, "gh"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
    await withInputFile(signals, async (inputPath) => {
      const run = () => spawnSync((Bun.which("node") ?? "node"), [cliPath, "--input", inputPath, "--repo", "o/n"], {
        cwd: fixture,
        env: { ...process.env, PATH: `${fixture}${path.delimiter}${process.env.PATH}` },
        encoding: "utf8",
      });
      const first = run();
      assert.equal(first.status, 0, first.stderr);
      const report = JSON.parse(first.stdout);
      assert.equal(report.drafts.length, 2);
      assert.match(report.nextStep, /issue create --repo o\/n --draft <draftPath>/);
      for (const { draftPath } of report.drafts) {
        assert.equal(path.dirname(draftPath), path.join(fixture, "tmp", "issue-drafts"));
        assert.deepEqual(Object.keys(JSON.parse(await readFile(draftPath, "utf8"))), ["title", "body"]);
      }
      assert.deepEqual(JSON.parse(run().stdout).drafts, report.drafts);
      assert.equal((await readdir(path.join(fixture, "tmp", "issue-drafts"))).length, 2);
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("debt-remediate exits 1 and names the error when a draft cannot be written", async () => {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), "debt-remediate-unwritable-")));
  try {
    initGitFixture(fixture, { commit: null });
    await writeFile(path.join(fixture, "tmp"), "");
    const signals = [1, 2].map((n) => buildSignal({ id: uuid(n), location: { filePath: "src/auth/login.mjs" }, severityHint: "critical" }));
    await withInputFile(signals, async (inputPath) => {
      const result = spawnSync((Bun.which("node") ?? "node"), [cliPath, "--input", inputPath, "--repo", "o/n"], { cwd: fixture, encoding: "utf8" });
      assert.equal(result.status, 1, result.stdout);
      const report = JSON.parse(result.stderr);
      assert.equal(report.ok, false);
      assert.ok(report.drafts[0].error);
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("debt-remediate non-actionable outcomes produce zero draft entries", async () => {
  // Low-severity signals with info severityHint → score should stay below ITEM_THRESHOLD
  const signals = [
    buildSignal({ id: uuid(1), location: { filePath: "src/misc/notes.txt" }, severityHint: "info" }),
    buildSignal({ id: uuid(2), location: { filePath: "src/misc/notes.txt" }, severityHint: "info" }),
  ];

  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--dry-run", "--repo", "test/test"]);
    assert.equal(result.status, 0);

    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    // With low-severity info signals on a non-source file, expect 0 remediation items
    assert.equal(report.remediationItems, 0, `Expected 0 remediation items, got ${report.remediationItems}`);
    assert.equal(report.drafts.length, 0);
    // Non-actionable outcomes should appear in their respective buckets
    const totalNonActionable = report.deferred + report.watching + report.dismissed + report.debtEpics;
    assert.ok(totalNonActionable >= 1, `Expected some non-actionable outcome, got none`);
  });
});

test("debt-remediate without --repo targets the repository of the working directory", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "debt-remediate-cwd-"));
  try {
    initGitFixture(fixture, { remote: "git@github.com:fixture-owner/fixture-repo.git", commit: null });
    await withInputFile([buildSignal({ id: uuid(1) })], async (inputPath) => {
      const result = spawnSync((Bun.which("node") ?? "node"), [cliPath, "--input", inputPath, "--dry-run"], {
        cwd: fixture,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).repo, "fixture-owner/fixture-repo");
    });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("debt-remediate unknown flag exits with error", async () => {
  const signals = [buildSignal()];
  await withInputFile(signals, async (inputPath) => {
    const result = runCli(["--input", inputPath, "--unknown-flag"]);
    assert.equal(result.status, 1);
    const err = JSON.parse(result.stderr);
    assert.equal(err.ok, false);
    assert.match(err.error, /Unknown flag/);
  });
});
