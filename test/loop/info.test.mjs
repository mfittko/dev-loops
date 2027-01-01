import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { ASYNC_CONTEXT_ENV_MARKERS, RUN_ID_MARKERS } from "@dev-loops/core/loop/run-context";
import { formatIssueSummary } from "../../scripts/loop/info.mjs";
import { ensureTrustConfigCheckout, initGitFixture, resolverTestEnv, runNode as runNodeHelper, writeGhStub } from "../_helpers.mjs";

const infoScriptPath = path.resolve("scripts/loop/info.mjs");

const runNode = (args = [], options = {}) => runNodeHelper(infoScriptPath, args, options);

test("formatIssueSummary reports acceptance criteria present for a matrix-only issue body", () => {
  const matrixBody = [
    "## Objective", "", "Why.", "",
    "## AC / DoD matrix", "",
    "| Outcome | Evidence |", "|---|---|", "| It works | A test proves it |", "",
    "## Non-goals", "", "- nothing else", "",
  ].join("\n");
  const issue = { number: 1, title: "T", state: "OPEN", body: matrixBody };
  assert.match(formatIssueSummary(issue, null, null), /Acceptance criteria: present/);
  assert.match(formatIssueSummary({ ...issue, body: "## Objective\n\nWhy.\n" }, null, null), /Acceptance criteria: missing/);
  // A checklist-only section is present even though it fails the refinement floor (no matrix).
  assert.match(formatIssueSummary({ ...issue, body: "## Acceptance Criteria\n\n- [ ] works\n" }, null, null), /Acceptance criteria: present/);
});

// ── Argument parsing ────────────────────────────────────────────────

test("info.mjs --help shows usage", async () => {
  const { code, stdout, stderr } = await runNode(["--help"]);
  assert.equal(code, 0);
  assert.ok(stdout.includes("Usage:"));
  assert.ok(stdout.includes("--issue"));
  assert.ok(stdout.includes("--pr"));
  assert.equal(stderr, "");
});

test("info.mjs requires --issue or --pr", async () => {
  const { code, stdout, stderr } = await runNode([]);
  assert.notEqual(code, 0);
  assert.match(stderr, /--issue <n> or --pr <n> is required/);
  assert.equal(stdout, "");
});

test("info.mjs rejects --issue and --pr together", async () => {
  const { code, stdout, stderr } = await runNode(["--issue", "1", "--pr", "2"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /--issue and --pr are mutually exclusive/);
});

test("info.mjs rejects negative --issue", async () => {
  const { code, stderr } = await runNode(["--issue", "-5"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /--issue must be a positive integer/);
});

test("info.mjs rejects non-numeric --issue", async () => {
  const { code, stderr } = await runNode(["--issue", "abc"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /--issue must be a positive integer/);
});

test("info.mjs rejects negative --pr", async () => {
  const { code, stderr } = await runNode(["--pr", "-5"]);
  assert.notEqual(code, 0);
  assert.match(stderr, /--pr must be a positive integer/);
});

test("info.mjs rejects unknown args", async () => {
  const { code, stderr } = await runNode(["--issue", "1", "--bogus"]);
  assert.notEqual(code, 0);
  assert.ok(stderr.includes("Unknown argument"));
});

test("info.mjs preserves --repo validation wording", async () => {
  const { code, stderr } = await runNode(["--issue", "1", "--repo", "not-a-slug"]);
  assert.notEqual(code, 0);
  assert.ok(stderr.includes("Invalid repo slug: --repo must match <owner/name>"));
});

// ── --json flag ──────────────────────────────────────────────────────

test("info.mjs --json with --help still shows usage text", async () => {
  const { code, stdout } = await runNode(["--json", "--help"]);
  assert.equal(code, 0);
  assert.ok(stdout.includes("Usage:"));
});

// ── Integration: issue mode (with gh stubs + git repo) ───────────────

test("info.mjs --issue produces human-readable output with gh stubs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-issue-"));
  try {
    const repoSlug = "test-owner/test-repo";
    const issueNumber = 42;
    const issueBody = "## Summary\nTest issue\n\n## Acceptance Criteria\n- It works";

    // Initialize temp git repo with origin remote matching repoSlug
    // so the startup resolver can auto-detect the repo slug
    // The startup resolver (a child of info.mjs) reads the trust config from the default branch, so the fixture
    // needs a commit and a resolvable origin/HEAD; the helper only acts on a script that itself loads the config.
    initGitFixture(tmpDir, { branch: "main", remote: `https://github.com/${repoSlug}.git` });
    ensureTrustConfigCheckout(tmpDir);

    const ghPath = path.join(tmpDir, "gh");
    const ghScript = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      `const repo = "${repoSlug}";`,
      `if (args[0] === "api" && args[1] === "graphql") {`,
      `  process.stdout.write(JSON.stringify({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) + "\\n");`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === "issue" && args[1] === "view") {`,
      `  const issueNum = parseInt(args[2]);`,
      `  if (issueNum === ${issueNumber}) {`,
      `    process.stdout.write(JSON.stringify({`,
      `      number: ${issueNumber},`,
      `      title: "Test issue title",`,
      `      body: ${JSON.stringify(issueBody)},`,
      `      state: "OPEN",`,
      `      labels: [],`,
      `      assignees: [],`,
      `      milestone: null,`,
      // The start check of the resolver reads an accepted triage verdict.
      `      comments: [{ body: "<!-- dev-loops:triage-verdict issue=${issueNumber} decision=accept level=P2 execution=j1-aa -->", authorAssociation: "OWNER", author: { login: "o" } }],`,
      `      url: "https://github.com/${repoSlug}/issues/${issueNumber}"`,
      `    }) + "\\n");`,
      `    process.exit(0);`,
      `  }`,
      `  process.exit(1);`,
      `}`,
      `// gh pr view for linked PR detection (won't be called if no linked PR)`,
      `process.exit(1);`,
    ].join("\n");

    await writeFile(ghPath, ghScript);
    await import("fs").then(fs => fs.promises.chmod(ghPath, 0o755));

    // Linkage detection runs the real module-relative detect-linked-issue-pr.mjs,
    // which issues one `gh api graphql` timeline query answered by the stub above
    // (no linked PR), so the strategy/route fields this test asserts resolve.
    const { code, stdout, stderr } = await runNode(["--issue", String(issueNumber), "--repo", repoSlug], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}`, DEVLOOPS_RUN_ID: "info-test" },
      cwd: tmpDir,
    });

    assert.equal(code, 0, `Expected exit 0, got ${code}. stderr: ${stderr}`);
    assert.ok(stdout.includes(`Issue #${issueNumber}`), `Expected "Issue #${issueNumber}" in:\n${stdout}`);
    assert.ok(stdout.includes("Test issue title"), `Expected title in:\n${stdout}`);
    assert.ok(stdout.includes("OPEN"), `Expected OPEN in:\n${stdout}`);
    // Assert acceptance-criteria fields from startup resolver
    assert.ok(stdout.includes("Strategy:") || stdout.includes("Loop state:") || stdout.includes("Route:"),
      `Expected strategy/route/next-action fields in:\n${stdout}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("info.mjs --issue auto-detects repo slug and passes owner/repo to gh", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-issue-autorepo-"));
  try {
    const repoSlug = "test-owner/test-repo";
    const issueNumber = 42;

    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", `https://github.com/${repoSlug}.git`], { cwd: tmpDir, stdio: "ignore" });

    const ghPath = path.join(tmpDir, "gh");
    const ghScript = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      `const expectedRepo = "${repoSlug}";`,
      "const repoIndex = args.indexOf('--repo');",
      "const repoValue = repoIndex >= 0 ? args[repoIndex + 1] : undefined;",
      "if (repoValue !== expectedRepo) {",
      "  process.stderr.write(`unexpected --repo: ${String(repoValue)}\\n`);",
      "  process.exit(2);",
      "}",
      "if (args[0] === 'issue' && args[1] === 'view') {",
      `  if (parseInt(args[2], 10) === ${issueNumber}) {`,
      "    process.stdout.write(JSON.stringify({",
      `      number: ${issueNumber},`,
      "      title: 'Auto repo issue',",
      "      body: '',",
      "      state: 'OPEN',",
      "      labels: [],",
      "      assignees: [],",
      "      milestone: null,",
      `      url: "https://github.com/${repoSlug}/issues/${issueNumber}"`,
      "    }) + '\\n');",
      "    process.exit(0);",
      "  }",
      "}",
      "process.exit(1);",
    ].join("\n");

    await writeFile(ghPath, ghScript);
    await import("fs").then(fs => fs.promises.chmod(ghPath, 0o755));

    const { code, stdout, stderr } = await runNode(["--issue", String(issueNumber)], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}` },
      cwd: tmpDir,
    });

    assert.equal(code, 0, `Expected exit 0, got ${code}. stderr: ${stderr}`);
    assert.ok(stdout.includes(`Issue #${issueNumber}`), `Expected Issue #${issueNumber} in:\n${stdout}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── Integration: --json output ───────────────────────────────────────

test("info.mjs --issue --json produces valid JSON with gh stubs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-json-"));
  try {
    const repoSlug = "test-owner/test-repo";
    const issueNumber = 1;

    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", `https://github.com/${repoSlug}.git`], { cwd: tmpDir, stdio: "ignore" });

    const ghPath = path.join(tmpDir, "gh");
    const ghScript = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      `const repo = "${repoSlug}";`,
      `if (args[0] === "issue" && args[1] === "view") {`,
      `  process.stdout.write(JSON.stringify({`,
      `    number: ${issueNumber}, title: "JSON test", body: "", state: "OPEN",`,
      `    labels: [], assignees: [], milestone: null,`,
      `    url: "https://github.com/${repoSlug}/issues/${issueNumber}"`,
      `  }) + "\\n");`,
      `  process.exit(0);`,
      `}`,
      `process.exit(1);`,
    ].join("\n");

    await writeFile(ghPath, ghScript);
    await import("fs").then(fs => fs.promises.chmod(ghPath, 0o755));

    const { code, stdout, stderr } = await runNode(["--issue", "1", "--repo", repoSlug, "--json"], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}`, DEVLOOPS_RUN_ID: "info-test" },
      cwd: tmpDir,
    });

    assert.equal(code, 0, `Expected exit 0, got ${code}. stderr: ${stderr}`);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.kind, "issue");
    assert.equal(parsed.issue.number, issueNumber);
    assert.equal(parsed.issue.title, "JSON test");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── Integration: PR mode (with gh stubs) ─────────────────────────────

test("info.mjs --pr produces human-readable output with gh stubs", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-pr-"));
  initGitFixture(tmpDir);
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, queue: { ghMinIntervalMs: 0 } }));
  try {
    const repoSlug = "test-owner/test-repo";
    const prNumber = 99;
    const prTitle = "Test PR title";

    const ghPath = path.join(tmpDir, "gh");
    const ghScript = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      `const repo = "${repoSlug}";`,
      `if (args[0] === "pr" && args[1] === "view") {`,
      `  const prNum = parseInt(args[2]);`,
      `  if (prNum === ${prNumber}) {`,
      `    process.stdout.write(JSON.stringify({`,
      `      number: ${prNumber},`,
      `      title: ${JSON.stringify(prTitle)},`,
      `      body: "",`,
      `      state: "OPEN",`,
      `      isDraft: false,`,
      `      headRefName: "feature-branch",`,
      `      baseRefName: "main",`,
      `      author: { login: "testuser" },`,
      `      mergedAt: null,`,
      `      url: "https://github.com/${repoSlug}/pull/${prNumber}",`,
      `      reviewRequests: []`,
      `    }) + "\\n");`,
      `    process.exit(0);`,
      `  }`,
      `  process.exit(1);`,
      `}`,
      `process.exit(1);`,
    ].join("\n");

    await writeFile(ghPath, ghScript);
    await import("fs").then(fs => fs.promises.chmod(ghPath, 0o755));

    const { code, stdout, stderr } = await runNode(["--pr", String(prNumber), "--repo", repoSlug], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}` },
      cwd: tmpDir,
    });

    assert.equal(code, 0, `Expected exit 0, got ${code}. stderr: ${stderr}`);
    assert.ok(stdout.includes(`PR #${prNumber}`), `Expected PR #${prNumber} in:\n${stdout}`);
    assert.ok(stdout.includes(prTitle), `Expected title in:\n${stdout}`);
    assert.ok(stdout.includes("feature-branch"), `Expected branch in:\n${stdout}`);
    assert.ok(stdout.includes("OPEN"), `Expected OPEN in:\n${stdout}`);
    assert.ok(stdout.includes("testuser"), `Expected author in:\n${stdout}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

const ROLLUP_REPO = "test-owner/test-repo";
const rollupPr = (mergeStateStatus, statusCheckRollup) => ({
  number: 42, title: "Unstable PR", body: "", state: "OPEN", isDraft: false,
  headRefName: "feature-branch", baseRefName: "main", author: { login: "testuser" }, mergedAt: null,
  mergeable: "MERGEABLE", mergeStateStatus, statusCheckRollup,
  url: `https://github.com/${ROLLUP_REPO}/pull/42`, reviewRequests: [],
});

// The Mergeable line forwards prData.statusCheckRollup into
// classifyBenignGateEvidenceUnstable; these integration cases exercise both the
// wiring (statusCheckRollup requested + forwarded) and the UNSTABLE branch.
// `rules` answers GET repos/<repo>/rules/branches/main; null makes the call fail.
async function runPrInfoWithRollup(mergeStateStatus, statusCheckRollup, rules = [], extraArgs = []) {
  const gh = (args) => {
    if (args[0] === "api" && args[1] === `repos/${ROLLUP_REPO}/rules/branches/main?per_page=100` && rules !== null) {
      return JSON.stringify(rules);
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "42") {
      // Guard the REQUEST half of the wiring: fail closed unless buildPrInfo asked
      // for statusCheckRollup, so the test breaks if that field is dropped from
      // the --json query rather than passing on the unconditional fixture below.
      const fields = String(args[args.indexOf("--json") + 1]).split(",");
      if (!fields.includes("statusCheckRollup")) throw new Error("stub: --json did not request statusCheckRollup");
      return JSON.stringify(rollupPr(mergeStateStatus, statusCheckRollup));
    }
    throw new Error(`stub: unexpected gh ${args.join(" ")}`);
  };
  const readback = () => { throw new Error("stub: no handoff or gate readback"); };
  return { stdout: await runPrCli(extraArgs, readback, { pr: "42", repo: ROLLUP_REPO, gh }) };
}

// A real process run with a gh on PATH, so the gate detector child fails for real.
async function spawnPrInfo(extraArgs = []) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-unstable-"));
  initGitFixture(tmpDir);
  await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify({ version: 1, queue: { ghMinIntervalMs: 0 } }));
  const ghPath = path.join(tmpDir, "gh");
  const ghScript = [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    `if (args[0] === "api" && args[1] === "repos/${ROLLUP_REPO}/rules/branches/main?per_page=100") {`,
    `  process.stdout.write("[]\\n");`,
    `  process.exit(0);`,
    `}`,
    `if (args[0] === "pr" && args[1] === "view" && args[2] === "42") {`,
    `  process.stdout.write(${JSON.stringify(JSON.stringify(rollupPr("CLEAN", [])))} + "\\n");`,
    `  process.exit(0);`,
    `}`,
    `process.exit(1);`,
  ].join("\n");
  await writeFile(ghPath, ghScript);
  chmodSync(ghPath, 0o755);
  try {
    return await runNode(["--pr", "42", "--repo", ROLLUP_REPO, ...extraArgs], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}` },
      cwd: tmpDir,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test("info.mjs --pr labels a benign UNSTABLE (gate-evidence green, only superseded job cancellations) as MERGEABLE", async () => {
  const { stdout } = await runPrInfoWithRollup("UNSTABLE", [
    { context: "gate-evidence", state: "SUCCESS" },
    { name: "gate-evidence-runner", status: "COMPLETED", conclusion: "CANCELLED" },
    { name: "gate-evidence-reporter", status: "COMPLETED", conclusion: "CANCELLED" },
    { name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
  ]);
  assert.match(stdout, /Mergeable: .*MERGEABLE \(UNSTABLE — benign/);
});

test("info.mjs --pr labels a non-benign UNSTABLE (a real failing check) for investigation", async () => {
  const { stdout } = await runPrInfoWithRollup("UNSTABLE", [
    { context: "gate-evidence", state: "SUCCESS" },
    { name: "verify", status: "COMPLETED", conclusion: "FAILURE" },
  ]);
  assert.match(stdout, /Mergeable: .*UNSTABLE — .*investigate before merge/);
});

// ── Ruleset projection (#2478) ───────────────────────────────────────

// Ruleset 16690242 on main, as observed on PR #2450.
const MAIN_RULESET = [
  { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: [{ context: "gate-evidence" }] } },
  { type: "pull_request", parameters: { required_approving_review_count: 0, require_extra_approval_for_unattributed_changes: true } },
];
const GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE = [
  { name: "changes", status: "COMPLETED", conclusion: "SUCCESS" },
  { name: "verify", status: "COMPLETED", conclusion: "SUCCESS" },
];

test("summarizeBranchRules names a ruleset-required check absent from the rollup", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  assert.deepEqual(summarizeBranchRules(MAIN_RULESET, GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE).missingRequiredChecks, ["gate-evidence"]);
  const withGateEvidence = [...GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, { context: "gate-evidence", state: "SUCCESS" }];
  assert.deepEqual(summarizeBranchRules(MAIN_RULESET, withGateEvidence).missingRequiredChecks, []);
});

test("summarizeBranchRules fails closed on a reported required check that is neither success nor pending", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const cancelled = [...GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, { name: "gate-evidence", status: "COMPLETED", conclusion: "CANCELLED" }];
  const summary = summarizeBranchRules(MAIN_RULESET, cancelled);
  assert.deepEqual(summary.failedRequiredChecks, ["gate-evidence"]);
  assert.deepEqual(summary.pendingRequiredChecks, []);
  assert.deepEqual(summary.missingRequiredChecks, []);
});

test("summarizeBranchRules judges a required check by its latest run only", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const cancelled = { name: "gate-evidence", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-09-01T10:00:00Z", completedAt: "2026-09-01T10:01:00Z" };
  const rerunGreen = { name: "gate-evidence", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-01T10:02:00Z", completedAt: "2026-09-01T10:05:00Z" };
  const green = summarizeBranchRules(MAIN_RULESET, [...GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, cancelled, rerunGreen]);
  assert.deepEqual(green.failedRequiredChecks, []);
  assert.deepEqual(green.missingRequiredChecks, []);
  assert.deepEqual(green.pendingRequiredChecks, []);
  // A latest CANCELLED run still fails closed.
  const cancelledLast = { ...cancelled, startedAt: "2026-09-01T10:06:00Z", completedAt: "2026-09-01T10:07:00Z" };
  assert.deepEqual(summarizeBranchRules(MAIN_RULESET, [rerunGreen, cancelledLast]).failedRequiredChecks, ["gate-evidence"]);
  // A pending re-run (zero completedAt) orders by its startedAt.
  const pendingRerun = { name: "gate-evidence", status: "IN_PROGRESS", conclusion: null, startedAt: "2026-09-01T10:08:00Z", completedAt: "0001-01-01T00:00:00Z" };
  assert.deepEqual(summarizeBranchRules(MAIN_RULESET, [cancelled, pendingRerun]).pendingRequiredChecks, ["gate-evidence"]);
  // Overlapping runs: an older run that finishes later never masks a newer
  // failed or pending run.
  const olderSlowGreen = { name: "gate-evidence", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-09-01T10:00:00Z", completedAt: "2026-09-01T10:10:00Z" };
  const newerFastFail = { name: "gate-evidence", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-09-01T10:01:00Z", completedAt: "2026-09-01T10:02:00Z" };
  const overlapFail = summarizeBranchRules(MAIN_RULESET, [olderSlowGreen, newerFastFail]);
  assert.deepEqual(overlapFail.failedRequiredChecks, ["gate-evidence"]);
  const newerPending = { name: "gate-evidence", status: "IN_PROGRESS", conclusion: null, startedAt: "2026-09-01T10:01:00Z", completedAt: "0001-01-01T00:00:00Z" };
  const overlapPending = summarizeBranchRules(MAIN_RULESET, [olderSlowGreen, newerPending]);
  assert.deepEqual(overlapPending.pendingRequiredChecks, ["gate-evidence"]);
  assert.deepEqual(overlapPending.failedRequiredChecks, []);
  // Missing timestamps keep every entry, so the normalizer fails closed.
  const untimed = [{ name: "gate-evidence", status: "COMPLETED", conclusion: "CANCELLED" }, { name: "gate-evidence", status: "COMPLETED", conclusion: "SUCCESS" }];
  assert.deepEqual(summarizeBranchRules(MAIN_RULESET, untimed).failedRequiredChecks, ["gate-evidence"]);
});

test("summarizeBranchRules names code owner and last push approvals until the PR is approved", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const rules = [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true, require_last_push_approval: true } }];
  const pending = summarizeBranchRules(rules, [], "REVIEW_REQUIRED").operatorApprovals;
  assert.equal(pending.length, 3);
  assert.match(pending[1], /code owner review/);
  assert.match(pending[2], /most recent push/);
  assert.deepEqual(summarizeBranchRules(rules, [], "APPROVED").operatorApprovals, []);
});

test("summarizeBranchRules names the extra approval for unattributed changes only when required", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const approvals = summarizeBranchRules(MAIN_RULESET, []).operatorApprovals;
  assert.equal(approvals.length, 1);
  assert.match(approvals[0], /extra approval for unattributed changes/);
  const withoutExtra = [{ type: "pull_request", parameters: { required_approving_review_count: 0 } }];
  assert.deepEqual(summarizeBranchRules(withoutExtra, []).operatorApprovals, []);
});

test("summarizeBranchRules omits a count-based approval the PR already satisfies", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const rules = [{ type: "pull_request", parameters: { required_approving_review_count: 2, require_extra_approval_for_unattributed_changes: true } }];
  const pending = summarizeBranchRules(rules, [], "REVIEW_REQUIRED").operatorApprovals;
  assert.equal(pending.length, 2);
  assert.match(pending[0], /requires 2 approving review\(s\)/);
  const approved = summarizeBranchRules(rules, [], "APPROVED").operatorApprovals;
  assert.equal(approved.length, 1);
  assert.match(approved[0], /extra approval for unattributed changes/);
});

test("summarizeBranchRules reports an unresolved ruleset lookup", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  assert.equal(summarizeBranchRules(null, []).resolved, false);
  assert.equal(summarizeBranchRules([], []).resolved, true);
});

test("summarizeBranchRules tolerates malformed rules and rollup entries", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const cases = [
    { name: "Not Found object", rules: { message: "Not Found" }, rollup: [], resolved: false, missing: [] },
    { name: "rule without parameters", rules: [{ type: "required_status_checks" }, { type: "pull_request" }], rollup: [], resolved: true, missing: [] },
    { name: "non-array required_status_checks", rules: [{ type: "required_status_checks", parameters: { required_status_checks: { context: "gate-evidence" } } }], rollup: [], resolved: true, missing: [] },
    { name: "non-string context", rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: 7 }, { context: "gate-evidence" }] } }], rollup: [], resolved: true, missing: ["gate-evidence"] },
    { name: "null rollup entries", rules: MAIN_RULESET, rollup: [null, { context: "gate-evidence", state: "SUCCESS" }], resolved: true, missing: [] },
    { name: "empty rules array", rules: [], rollup: [null], resolved: true, missing: [] },
  ];
  for (const { name, rules, rollup, resolved, missing } of cases) {
    const summary = summarizeBranchRules(rules, rollup);
    assert.equal(summary.resolved, resolved, name);
    assert.deepEqual(summary.missingRequiredChecks, missing, name);
  }
});

test("summarizeBranchRules classifies reported required checks as pending or failed", async () => {
  const { summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: ["a", "b", "c", "d", "e", "f", "g"].map((context) => ({ context })) } }];
  const summary = summarizeBranchRules(rules, [
    { context: "a", state: "PENDING" },
    { context: "b", state: "ERROR" },
    { name: "c", status: "IN_PROGRESS", conclusion: null },
    { name: "d", status: "COMPLETED", conclusion: "TIMED_OUT" },
    { name: "e", status: "COMPLETED", conclusion: "SUCCESS" },
    // The shared rollup normalizer is case-insensitive.
    { context: "f", state: "pending" },
    { name: "g", status: "completed", conclusion: "failure" },
  ]);
  assert.deepEqual(summary.pendingRequiredChecks, ["a", "c", "f"]);
  assert.deepEqual(summary.failedRequiredChecks, ["b", "d", "g"]);
  assert.deepEqual(summary.missingRequiredChecks, []);
});

test("formatPrSummary renders a carried convergence and an unverified carry", async () => {
  const { formatPrSummary } = await import("../../scripts/loop/info.mjs");
  const pr = { number: 1, title: "t", state: "OPEN" };
  const carried = formatPrSummary(pr, { carriedConvergence: { source: "converged_once", reason: "r" } });
  assert.match(carried, /Copilot: re-request suppressed by the requester \(converged_once: r\)/);
  const unverified = formatPrSummary(pr, { carryUnverified: "carry facts unavailable" });
  assert.match(unverified, /Copilot: re-request advice unverified against the requester \(carry facts unavailable\)/);
});

test("formatPrSummary never renders a BLOCKED merge state as mergeable", async () => {
  const { formatPrSummary, summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const pr = { number: 1, title: "t", state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: [] };
  const unknown = formatPrSummary(pr, null, summarizeBranchRules([], []));
  assert.match(unknown, /Mergeable: ⏳ BLOCKED — reason not projected/);
  assert.doesNotMatch(unknown, /✅/);
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "a" }, { context: "b" }] } }];
  const known = formatPrSummary({ ...pr, statusCheckRollup: [{ context: "a", state: "PENDING" }, { context: "b", state: "FAILURE" }] }, null, summarizeBranchRules(rules, [{ context: "a", state: "PENDING" }, { context: "b", state: "FAILURE" }]));
  assert.match(known, /Mergeable: ⏳ BLOCKED — required check\(s\) pending: a; required check\(s\) failed: b/);
});

test("formatPrSummary keeps the observed CI state beside a missing required check", async () => {
  const { formatPrSummary, summarizeBranchRules } = await import("../../scripts/loop/info.mjs");
  const pr = { number: 1, title: "t", state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", statusCheckRollup: GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE };
  const rules = summarizeBranchRules(MAIN_RULESET, GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE);
  const green = formatPrSummary(pr, { snapshot: { ciStatus: "success" } }, rules);
  assert.match(green, /CI: observed checks green; ruleset-required check\(s\) not reported: gate-evidence/);
  assert.doesNotMatch(green, /CI success/);
  const red = formatPrSummary(pr, { snapshot: { ciStatus: "failure", ciConclusion: "verify" } }, rules);
  assert.match(red, /CI: CI ❌ \(verify\)/);
  assert.match(red, /Required checks: not reported at head: gate-evidence/);
});

test("info.mjs --pr names a missing ruleset-required check and the operator approval instead of CI success", async () => {
  const { stdout } = await runPrInfoWithRollup("BLOCKED", GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, MAIN_RULESET);
  // The injected readback throws (runPrInfoWithRollup), so no snapshot CI line renders.
  assert.match(stdout, /Required checks: not reported at head: gate-evidence/);
  assert.doesNotMatch(stdout, /CI success/);
  assert.doesNotMatch(stdout, /✅ MERGEABLE/);
  assert.match(stdout, /Operator blocker: .*extra approval for unattributed changes/);
});

test("info.mjs --pr --json emits the branchRules projection", async () => {
  const resolved = await runPrInfoWithRollup("BLOCKED", GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, MAIN_RULESET, ["--json"]);
  const { branchRules } = JSON.parse(resolved.stdout);
  assert.equal(branchRules.resolved, true);
  assert.deepEqual(branchRules.missingRequiredChecks, ["gate-evidence"]);
  const failed = await runPrInfoWithRollup("CLEAN", GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, null, ["--json"]);
  assert.equal(JSON.parse(failed.stdout).branchRules.resolved, false);
});

test("info.mjs --pr renders no Operator blocker line when the merge state is not BLOCKED", async () => {
  const withGateEvidence = [...GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, { context: "gate-evidence", state: "SUCCESS" }];
  const { stdout } = await runPrInfoWithRollup("CLEAN", withGateEvidence, MAIN_RULESET);
  assert.doesNotMatch(stdout, /Operator blocker/);
});

test("info.mjs --pr keeps a real failure visible beside a missing ruleset-required check", async () => {
  const { stdout } = await runPrInfoWithRollup("UNSTABLE", [
    { name: "verify", status: "COMPLETED", conclusion: "FAILURE" },
  ], MAIN_RULESET);
  // Only the Mergeable line carries the failure here: the injected readback
  // throws (runPrInfoWithRollup), so no snapshot CI line renders.
  assert.match(stdout, /Mergeable: ⏳ BLOCKED \(UNSTABLE\) — ruleset-required check\(s\) not reported: gate-evidence; .*investigate before merge/);
});

test("info.mjs --pr reports an incomplete projection when the ruleset lookup fails", async () => {
  const { stdout } = await runPrInfoWithRollup("CLEAN", GREEN_ROLLUP_WITHOUT_GATE_EVIDENCE, null);
  assert.match(stdout, /Mergeable: .*INCOMPLETE/);
  assert.doesNotMatch(stdout, /✅ MERGEABLE/);
});

test("info.mjs --pr auto-detects repo slug and passes owner/repo to gh", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-pr-autorepo-"));
  try {
    const repoSlug = "test-owner/test-repo";
    const prNumber = 99;

    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", `https://github.com/${repoSlug}.git`], { cwd: tmpDir, stdio: "ignore" });

    const ghPath = path.join(tmpDir, "gh");
    const ghScript = [
      "#!/usr/bin/env node",
      "const args = process.argv.slice(2);",
      `const expectedRepo = "${repoSlug}";`,
      "const repoIndex = args.indexOf('--repo');",
      "const repoValue = repoIndex >= 0 ? args[repoIndex + 1] : undefined;",
      "if (repoValue !== expectedRepo) {",
      "  process.stderr.write(`unexpected --repo: ${String(repoValue)}\\n`);",
      "  process.exit(2);",
      "}",
      "if (args[0] === 'pr' && args[1] === 'view') {",
      `  if (parseInt(args[2], 10) === ${prNumber}) {`,
      "    process.stdout.write(JSON.stringify({",
      `      number: ${prNumber},`,
      "      title: 'Auto repo PR',",
      "      body: '',",
      "      state: 'OPEN',",
      "      isDraft: false,",
      "      headRefName: 'feature-branch',",
      "      baseRefName: 'main',",
      "      author: { login: 'testuser' },",
      "      mergedAt: null,",
      `      url: "https://github.com/${repoSlug}/pull/${prNumber}",`,
      "      reviewRequests: []",
      "    }) + '\\n');",
      "    process.exit(0);",
      "  }",
      "}",
      "process.exit(1);",
    ].join("\n");

    await writeFile(ghPath, ghScript);
    await import("fs").then(fs => fs.promises.chmod(ghPath, 0o755));

    const { code, stdout, stderr } = await runNode(["--pr", String(prNumber)], {
      env: { ...process.env, PATH: `${tmpDir}:${process.env.PATH}` },
      cwd: tmpDir,
    });

    assert.equal(code, 0, `Expected exit 0, got ${code}. stderr: ${stderr}`);
    assert.ok(stdout.includes(`PR #${prNumber}`), `Expected PR #${prNumber} in:\n${stdout}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── Repo auto-detection failure ──────────────────────────────────────

test("info.mjs fails gracefully when repo cannot be detected", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "info-test-norepo-"));
  try {
    const { code, stderr } = await runNode(["--issue", "1"], {
      cwd: tmpDir,
    });
    assert.notEqual(code, 0);
    assert.ok(stderr.length > 0, "Expected stderr output on repo detection failure");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ── Stale-lane report (issue 1963) ───────────────────────────────────

const LANE_NOW = Date.parse("2026-11-30T12:00:00.000Z");
const minutesAgo = (m) => new Date(LANE_NOW - m * 60000).toISOString();

// A real linked worktree, so run-context writers treat the directory as a lane worktree.
function linkWorktree(root, worktree) {
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "--detach", worktree], { stdio: "ignore" });
}

async function laneFixture({ heartbeat = null, minted = null, claimAt = null, release = false, config = null, linked = false } = {}) {
  const { buildLaneInfo } = await import("../../scripts/loop/info.mjs");
  const { claimRunnerOwnership, releaseRunnerOwnership } = await import("../../scripts/loop/_pr-runner-coordination.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "info-lane-"));
  initGitFixture(root);
  if (config) await writeFile(path.join(root, ".devloops.json"), JSON.stringify({ version: 1, ...config }));
  const worktree = path.join(root, "tmp", "worktrees", "dev-loops", "pr-7");
  if (linked) linkWorktree(root, worktree);
  if (heartbeat || minted) {
    mkdirSync(path.join(worktree, ".pi"), { recursive: true });
    writeFileSync(path.join(worktree, ".pi", "dev-loop-run-context.json"), JSON.stringify({ runId: "r1", mintedAt: minted ?? heartbeat, ...(heartbeat ? { lastHeartbeatAt: heartbeat } : {}) }));
  }
  const repo = "o/r";
  if (claimAt) await claimRunnerOwnership({ repo, pr: 7, runId: "r1", cwd: root, now: claimAt });
  if (release) await releaseRunnerOwnership({ repo, pr: 7, runId: "r1", cwd: root, now: claimAt });
  const lane = (extra = {}) => buildLaneInfo({ kind: "pr", number: 7, repo, prNumber: 7, cwd: root, now: LANE_NOW, ...extra });
  return { root, worktree, lane };
}

test("lane report prints the newer of the heartbeat and the claim and is stale past the threshold", async () => {
  const { root, lane } = await laneFixture({ heartbeat: minutesAgo(300), claimAt: minutesAgo(200) });
  try {
    assert.deepEqual(await lane(), { lastActivityAt: minutesAgo(200), ageMinutes: 200, thresholdMinutes: 120, stale: true, resume: "loop startup --pr 7" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lane report: heartbeat only, mintedAt fallback, fresh claim keeps a stale heartbeat fresh", async () => {
  for (const [opts, age, stale] of [
    [{ heartbeat: minutesAgo(10) }, 10, false],
    [{ minted: minutesAgo(500) }, 500, true],
    [{ heartbeat: minutesAgo(500), claimAt: minutesAgo(5) }, 5, false],
  ]) {
    const { root, lane } = await laneFixture(opts);
    try {
      const result = await lane();
      assert.equal(result.ageMinutes, age);
      assert.equal(result.stale, stale);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("lane report: claim only is stale when old; a released claim falls back to the heartbeat", async () => {
  const claimOnly = await laneFixture({ claimAt: minutesAgo(400) });
  const released = await laneFixture({ heartbeat: minutesAgo(30), claimAt: minutesAgo(400), release: true });
  try {
    assert.equal((await claimOnly.lane()).stale, true);
    const result = await released.lane();
    assert.equal(result.stale, false);
    assert.equal(result.ageMinutes, 30);
  } finally {
    await rm(claimOnly.root, { recursive: true, force: true });
    await rm(released.root, { recursive: true, force: true });
  }
});

test("lane report: age equal to the threshold is not stale, one minute more is, and a stale age prints above the threshold", async () => {
  for (const [age, stale, printed] of [[120, false, 120], [121, true, 121], [120.5, true, 121]]) {
    const { root, lane } = await laneFixture({ heartbeat: minutesAgo(age) });
    try {
      const result = await lane();
      assert.equal(result.stale, stale);
      assert.equal(result.ageMinutes, printed);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("lane report: one parse pass, so a numeric mintedAt is unknown and never stale", async () => {
  const { root, worktree, lane } = await laneFixture();
  mkdirSync(path.join(worktree, ".pi"), { recursive: true });
  writeFileSync(path.join(worktree, ".pi", "dev-loop-run-context.json"), JSON.stringify({ runId: "r1", mintedAt: 1000 }));
  try {
    assert.deepEqual(await lane(), { lastActivityAt: null, ageMinutes: null, thresholdMinutes: 120, stale: false, resume: "loop startup --pr 7" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lane report: a valid heartbeat is used; an unparseable, empty or future one falls back to mintedAt", async () => {
  for (const [heartbeat, age] of [[minutesAgo(10), 10], ["x", 500], ["", 500], ["2999-01-01T00:00:00.000Z", 500]]) {
    const { root, worktree, lane } = await laneFixture();
    mkdirSync(path.join(worktree, ".pi"), { recursive: true });
    writeFileSync(path.join(worktree, ".pi", "dev-loop-run-context.json"), JSON.stringify({ runId: "r1", mintedAt: minutesAgo(500), lastHeartbeatAt: heartbeat }));
    try {
      const result = await lane();
      assert.equal(result.ageMinutes, age, `heartbeat ${JSON.stringify(heartbeat)}`);
      assert.equal(result.stale, age > 120);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("lane report: an old heartbeat is stale and a startup refresh makes the lane fresh", async () => {
  const { refreshRunContextHeartbeat } = await import("@dev-loops/core/loop/run-context");
  const { root, worktree, lane } = await laneFixture({ heartbeat: minutesAgo(300), linked: true });
  try {
    assert.equal((await lane()).stale, true);
    assert.equal(refreshRunContextHeartbeat({ env: { DEVLOOPS_RUN_ID: "r1" }, cwd: worktree, now: new Date(LANE_NOW - 60000) }) !== null, true);
    const after = await lane();
    assert.equal(after.stale, false);
    assert.equal(after.ageMinutes, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lane report: no timestamp is unknown and never stale; a corrupt file reads as unknown", async () => {
  const none = await laneFixture();
  const corrupt = await laneFixture();
  mkdirSync(path.join(corrupt.worktree, ".pi"), { recursive: true });
  writeFileSync(path.join(corrupt.worktree, ".pi", "dev-loop-run-context.json"), "{nope");
  try {
    for (const { lane } of [none, corrupt]) {
      assert.deepEqual(await lane(), { lastActivityAt: null, ageMinutes: null, thresholdMinutes: 120, stale: false, resume: "loop startup --pr 7" });
    }
  } finally {
    await rm(none.root, { recursive: true, force: true });
    await rm(corrupt.root, { recursive: true, force: true });
  }
});

test("lane report honors laneThresholdMinutes and workflow.stallDetection.enabled", async () => {
  const tuned = await laneFixture({ heartbeat: minutesAgo(30), config: { workflow: { stallDetection: { laneThresholdMinutes: 10 } } } });
  const off = await laneFixture({ heartbeat: minutesAgo(500), config: { workflow: { stallDetection: { enabled: false } } } });
  try {
    const result = await tuned.lane();
    assert.equal(result.thresholdMinutes, 10);
    assert.equal(result.stale, true);
    assert.equal(await off.lane(), null);
  } finally {
    await rm(tuned.root, { recursive: true, force: true });
    await rm(off.root, { recursive: true, force: true });
  }
});

test("lane report resolves an issue target's worktree and linked PR claim", async () => {
  const { root, lane } = await laneFixture({ claimAt: minutesAgo(50) });
  const issueWorktree = path.join(root, "tmp", "worktrees", "dev-loops", "issue-9");
  mkdirSync(path.join(issueWorktree, ".pi"), { recursive: true });
  writeFileSync(path.join(issueWorktree, ".pi", "dev-loop-run-context.json"), JSON.stringify({ runId: "r9", mintedAt: minutesAgo(400), lastHeartbeatAt: minutesAgo(5) }));
  try {
    const result = await lane({ kind: "issue", number: 9, prNumber: 7 });
    assert.equal(result.resume, "loop startup --issue 9");
    assert.equal(result.stale, false);
    assert.equal(result.ageMinutes, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const realMinutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

test("info.mjs --pr reads the lane before a readback can refresh the stale claim", async () => {
  const { root } = await laneFixture({ claimAt: realMinutesAgo(400) });
  try {
    const coordination = path.resolve("scripts/loop/_pr-runner-coordination.mjs");
    const ghPath = path.join(root, "gh");
    // The gh call stands in for the handoff readback: it rewrites the claim as fresh.
    await writeFile(ghPath, [
      "#!/usr/bin/env node",
      "(async () => {",
      `  const { claimRunnerOwnership } = await import(${JSON.stringify(coordination)});`,
      `  await claimRunnerOwnership({ repo: 'o/r', pr: 7, runId: 'r1', cwd: ${JSON.stringify(root)}, now: new Date().toISOString() });`,
      "  process.stdout.write(JSON.stringify({ number: 7, title: 'T', body: '', state: 'OPEN', isDraft: false, headRefName: 'h', baseRefName: 'main', author: { login: 'u' }, mergedAt: null, url: 'u', reviewRequests: [] }) + '\\n');",
      "})();",
    ].join("\n"));
    chmodSync(ghPath, 0o755);
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
    const result = await runNode(["--pr", "7", "--repo", "o/r", "--json", "--jq", ".lane"], { env, cwd: root });
    assert.equal(JSON.parse(result.stdout).stale, true, result.stderr);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("info.mjs --issue from a linked lane worktree leaves the run-context file byte-identical", async () => {
  const { root } = await laneFixture();
  const issueWorktree = path.join(root, "tmp", "worktrees", "dev-loops", "issue-9");
  execFileSync("git", ["-C", root, "remote", "add", "origin", "https://github.com/o/r.git"], { stdio: "ignore" });
  linkWorktree(root, issueWorktree);
  mkdirSync(path.join(issueWorktree, ".pi"), { recursive: true });
  const file = path.join(issueWorktree, ".pi", "dev-loop-run-context.json");
  writeFileSync(file, JSON.stringify({ runId: "r9", mintedAt: realMinutesAgo(300), lastHeartbeatAt: realMinutesAgo(300) }));
  try {
    const before = readFileSync(file, "utf8");
    const ghPath = path.join(root, "gh");
    await writeFile(ghPath, [
      "#!/usr/bin/env node",
      "const a = process.argv.slice(2);",
      "if (a[0] === 'issue' && a[1] === 'view') { process.stdout.write(JSON.stringify({ number: 9, title: 'T', body: '', state: 'OPEN', labels: [], assignees: [], milestone: null, url: 'u' }) + '\\n'); process.exit(0); }",
      "if (a[0] === 'api' && a[1] === 'graphql') { process.stdout.write(JSON.stringify({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }) + '\\n'); process.exit(0); }",
      "process.exit(1);",
    ].join("\n"));
    chmodSync(ghPath, 0o755);
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
    for (const marker of RUN_ID_MARKERS) delete env[marker];
    const result = await runNode(["--issue", "9", "--repo", "o/r", "--json", "--jq", ".lane"], { env, cwd: issueWorktree });
    assert.equal(JSON.parse(result.stdout).stale, true, result.stderr);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("info.mjs --pr --json prints the lane object and text prints the stale line without touching the run-context file", async () => {
  const { root, worktree } = await laneFixture({ heartbeat: realMinutesAgo(300) });
  try {
    const file = path.join(worktree, ".pi", "dev-loop-run-context.json");
    const before = readFileSync(file, "utf8");
    const ghPath = path.join(root, "gh");
    await writeFile(ghPath, [
      "#!/usr/bin/env node",
      "const a = process.argv.slice(2);",
      "if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(JSON.stringify({ number: 7, title: 'T', body: '', state: 'OPEN', isDraft: false, headRefName: 'h', baseRefName: 'main', author: { login: 'u' }, mergedAt: null, url: 'u', reviewRequests: [] }) + '\\n'); process.exit(0); }",
      "process.exit(1);",
    ].join("\n"));
    chmodSync(ghPath, 0o755);
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
    const json = await runNode(["--pr", "7", "--repo", "o/r", "--json", "--jq", ".lane"], { env, cwd: worktree });
    const lane = JSON.parse(json.stdout);
    assert.equal(lane.stale, true);
    assert.equal(lane.resume, "loop startup --pr 7");
    const text = await runNode(["--pr", "7", "--repo", "o/r"], { env, cwd: worktree });
    assert.match(text.stdout, /Last activity: \S+ \(\d+ min ago\)/);
    assert.match(text.stdout, /Stale lane: no activity for \d+ min \(threshold 120 min\)\. Resume: loop startup --pr 7/);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("info.mjs --pr with a run id leaves the claim byte-identical and gives the handoff readback no run id", async () => {
  const { root } = await laneFixture({ claimAt: realMinutesAgo(400) });
  try {
    const { defaultRunnerCoordinationFilePathForTarget } = await import("../../scripts/loop/_pr-runner-coordination.mjs");
    const claimFile = defaultRunnerCoordinationFilePathForTarget({ repo: "o/r", pr: 7 }, root);
    const before = readFileSync(claimFile, "utf8");
    ensureTrustConfigCheckout(root);
    const seen = path.join(root, "seen-run-ids.txt");
    const ghPath = path.join(root, "gh");
    // Every gh call records the run id its process sees; the readback child's calls must see none.
    await writeFile(ghPath, [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(seen)}, (process.env.DEVLOOPS_RUN_ID ?? '') + '\\n');`,
      "const a = process.argv.slice(2);",
      "if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(JSON.stringify({ number: 7, title: 'T', body: '', state: 'OPEN', isDraft: false, headRefName: 'h', baseRefName: 'main', author: { login: 'u' }, mergedAt: null, url: 'u', reviewRequests: [] }) + '\\n'); process.exit(0); }",
      "process.exit(1);",
    ].join("\n"));
    chmodSync(ghPath, 0o755);
    const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, DEVLOOPS_RUN_ID: "caller-run" };
    const result = await runNode(["--pr", "7", "--repo", "o/r", "--json", "--jq", ".handoff"], { env, cwd: root });
    assert.equal(readFileSync(claimFile, "utf8"), before);
    const ids = readFileSync(seen, "utf8").split("\n").slice(0, -1);
    // info's own gh calls keep the caller's run id; a gh call with none is the readback child's.
    assert.ok(ids.includes(""), `expected the readback to call gh without a run id: ${result.stdout} ${ids}`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("info.mjs ghJson keeps the RATE_LIMITED code from the gh seam", async () => {
  const { ghJson } = await import("../../scripts/loop/info.mjs");
  const limited = Object.assign(new Error("gh command failed: secondary rate limit"), { code: "RATE_LIMITED", resetAt: null });
  assert.throws(() => ghJson(["x"], undefined, () => { throw limited; }), (error) => error.code === "RATE_LIMITED" && error.cause === limited);
});

// ── Gate state ───────────────────────────────────────────────────────

const GATE_PR = { number: 2586, title: "t", state: "OPEN" };
const HEAD = "abc1234def5678";
const gateFixture = (overrides = {}) => ({
  ok: true,
  currentHeadSha: HEAD,
  draftGate: { verdict: "clean", headSha: "abc1234", currentHead: true },
  preApprovalGate: { verdict: "clean", headSha: "abc1234", currentHead: true },
  gateBoundary: "final_approval_ready",
  nextAction: "await_final_human_approval",
  ...overrides,
});

test("formatPrSummary prints the head, both gate verdicts with heads, the boundary and the next action", async () => {
  const { formatPrSummary } = await import("../../scripts/loop/info.mjs");
  const out = formatPrSummary({ ...GATE_PR, mergeable: "MERGEABLE" }, { snapshot: { unresolvedThreadCount: 0 } }, null, gateFixture());
  for (const line of [
    `Head: ${HEAD}`,
    "draft_gate: clean at abc1234",
    "pre_approval_gate: clean at abc1234",
    "Gate boundary: final_approval_ready",
    "Next: await_final_human_approval",
    "Mergeable: ✅ MERGEABLE",
    "Unresolved threads: 0",
  ]) assert.ok(out.split("\n").includes(`  ${line}`), `missing "${line}" in:\n${out}`);
});

test("formatPrSummary marks an older verdict head as earlier and a gate without a head as none", async () => {
  const { formatPrSummary } = await import("../../scripts/loop/info.mjs");
  const out = formatPrSummary(GATE_PR, null, null, gateFixture({
    draftGate: { verdict: "clean", headSha: "c94679e", currentHead: false },
    preApprovalGate: { verdict: null, headSha: null, currentHead: false },
  }));
  assert.match(out, /^ {2}draft_gate: clean at earlier head c94679e$/m);
  assert.match(out, /^ {2}pre_approval_gate: none$/m);
});

test("formatPrSummary prints a multi-line gate readback error on one line and no handoff Next", async () => {
  const { formatPrSummary } = await import("../../scripts/loop/info.mjs");
  const out = formatPrSummary(GATE_PR, { nextAction: "continue to pre_approval_gate" }, null, { error: "Command failed: node x\n{\"ok\":false}\n" });
  assert.match(out, /^ {2}Gate: unavailable \(Command failed: node x \{"ok":false\}\)$/m);
  assert.doesNotMatch(out, /continue to pre_approval_gate|Next:/);
});

async function runPrCli(extraArgs, readback, {
  pr = "2586",
  repo = "o/r",
  gh = () => JSON.stringify({ number: 2586, title: "t", state: "CLOSED" }),
} = {}) {
  const { runCli } = await import("../../scripts/loop/info.mjs");
  let out = "";
  await runCli(["--pr", pr, "--repo", repo, ...extraArgs], {
    stdout: { write: (chunk) => { out += chunk; } },
    gh,
    readback,
  });
  return out;
}

test("info.mjs --pr takes gate and Next from the detector stdout and keeps handoff.nextAction in JSON only", async () => {
  const handoff = { nextAction: "continue to pre_approval_gate" };
  const calls = [];
  const readback = (scriptPath, args) => {
    calls.push([path.basename(scriptPath), args]);
    return scriptPath.endsWith("copilot-pr-handoff.mjs") ? handoff : gateFixture();
  };
  const json = JSON.parse(await runPrCli(["--json"], readback));
  assert.deepEqual(calls.filter(([name]) => name !== "copilot-pr-handoff.mjs"), [["detect-pr-gate-coordination-state.mjs", ["--repo", "o/r", "--pr", "2586", "--read-only"]]]);
  assert.deepEqual(json.gate, gateFixture());
  assert.equal(json.handoff.nextAction, handoff.nextAction);
  const text = await runPrCli([], readback);
  assert.match(text, /^ {2}Next: await_final_human_approval$/m);
  assert.doesNotMatch(text, /continue to pre_approval_gate/);
});

test("runReadback spawns the script from the main checkout without run-id markers and with a timeout", async () => {
  const { runReadback } = await import("../../scripts/loop/info.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "info-test-readback-"));
  const saved = Object.fromEntries(ASYNC_CONTEXT_ENV_MARKERS.map((marker) => [marker, process.env[marker]]));
  try {
    initGitFixture(root);
    mkdirSync(path.join(root, "sub"));
    for (const marker of RUN_ID_MARKERS) process.env[marker] = `${marker}-run`;
    const calls = [];
    const script = path.resolve("scripts/loop/detect-pr-gate-coordination-state.mjs");
    const result = runReadback(script, ["--repo", "o/r", "--pr", "7"], path.join(root, "sub"), (...call) => { calls.push(call); return "{\"ok\":true}"; });
    assert.deepEqual(result, { ok: true });
    const [[bin, argv, options]] = calls;
    assert.equal(bin, process.execPath);
    assert.deepEqual(argv, [script, "--repo", "o/r", "--pr", "7"]);
    assert.equal(realpathSync(options.cwd), realpathSync(root));
    for (const marker of ASYNC_CONTEXT_ENV_MARKERS) assert.ok(!(marker in options.env), marker);
    assert.equal(options.timeout, 120_000);
  } finally {
    for (const [marker, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[marker];
      else process.env[marker] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("info.mjs --pr reports a timed-out or non-JSON gate readback as gate.error", async () => {
  const { runReadback } = await import("../../scripts/loop/info.mjs");
  for (const [exec, expected] of [
    [() => { throw new Error("spawnSync node ETIMEDOUT"); }, /ETIMEDOUT/],
    [() => "not json", /JSON/i],
  ]) {
    const out = await runPrCli(["--json"], (scriptPath, args, cwd) => runReadback(scriptPath, args, cwd, exec));
    assert.match(JSON.parse(out).gate.error, expected);
  }
});

test("info.mjs --pr exits 0 with Gate: unavailable and gate.error when the detector child fails", async () => {
  const text = await spawnPrInfo();
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^ {2}Gate: unavailable \(Command failed: .*detect-pr-gate-coordination-state\.mjs.*\)$/m);
  assert.doesNotMatch(text.stdout, /Next:/);
  const json = await spawnPrInfo(["--json"]);
  assert.equal(json.code, 0, json.stderr);
  assert.match(JSON.parse(json.stdout).gate.error, /detect-pr-gate-coordination-state/);
});

test("info.mjs --issue shows the startup state and the triage answer of an ineligible issue, in text and JSON", async () => {
  const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), "info-test-triage-")));
  try {
    initGitFixture(dir, { remote: "git@github.com:mfittko/dev-loops.git" });
    const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    // The comment-trust load of the start check reads the default branch.
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const noLinkedPr = { assertArgs: ["api", "graphql"], stdout: JSON.stringify({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } }) };
    const entries = [
      { assertArgs: ["issue", "view", "number,title,body,state,labels,assignees,milestone,url"], stdout: JSON.stringify({ number: 7, title: "T", body: "B", state: "OPEN", labels: [], assignees: [] }) },
      { assertArgs: ["issue", "view", "labels"], stdout: JSON.stringify({ labels: [{ name: "prio:3" }] }) },
      { assertArgs: ["issue", "view", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      noLinkedPr,
      noLinkedPr,
      { assertArgs: ["api", "graphql", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify({
        body: "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| it works | a test proves it |\n\n## Non-goals\n\n- none\n\n## Simplest design\n\nOne predicate.\n",
        lastEditedAt: null,
        comments: { nodes: [{ body: "## 🔬 Grill / refinement results\n\nVerdict: grill-clean.\n\nsimplicity-review: 1 findings, 1 corrected, 0 rejected", createdAt: "2026-11-06T10:00:00Z" }] },
      }) },
      { assertArgs: ["api", "graphql", "number=7"], stdout: JSON.stringify({ data: { repository: { issue: { parent: null } } } }) },
      { assertArgContains: ["query TriageComments"], stdout: JSON.stringify([{ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }]) },
    ];
    const run = async (extra) => {
      const stubDir = await mkdtemp(path.join(os.tmpdir(), "info-test-triage-gh-"));
      try {
        const stub = await writeGhStub(stubDir, entries, { matchMode: "claims" });
        const result = await runNode(["--issue", "7", ...extra], { cwd: dir, env: { ...stub.env, ...resolverTestEnv() } });
        assert.equal(result.code, 0, result.stderr);
        return result.stdout;
      } finally {
        await rm(stubDir, { recursive: true, force: true });
      }
    };
    const text = await run([]);
    for (const line of [/^ {2}Loop state: /m, /^ {2}Strategy: /m, /^ {2}Route: /m, /^ {2}Next: /m, /^ {2}Triage: priority_p3: /m]) assert.match(text, line);
    assert.doesNotMatch(text, /Startup: unavailable/);
    const { startup } = JSON.parse(await run(["--json"]));
    assert.equal(startup.triage.answer, "priority_p3");
    assert.match(startup.triage.recovery, /Approve start of mfittko\/dev-loops issue #7\?/);
    assert.equal(startup.error, undefined);

    // Untriaged, and the resolver refuses the invalid Base branch line after the triage answer.
    entries[1].stdout = JSON.stringify({ labels: [] });
    entries[5].stdout = entries[5].stdout.replace("One predicate.", "One predicate.\\n\\nBase branch: main");
    const failed = await run([]);
    assert.match(failed, /^ {2}Startup: unavailable \(.*Base branch/m);
    assert.match(failed, /^ {2}Triage: /m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
