// loop startup per readable, unreadable and refused input: exit code, structured result,
// the order of the GitHub writes and the lane state the run leaves behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { ISSUE_PARENT_QUERY } from "@dev-loops/core/github/issue-ops";
import { resolveWorktreePath } from "@dev-loops/core/loop/handoff-envelope";
import { claimRunnerOwnership, loadRunnerCoordinationState } from "../../scripts/loop/_pr-runner-coordination.mts";
import { initGitFixture, resolverTestEnv, runNode, withTempDir, writeGhStub } from "../_helpers.mjs";

const STARTUP = path.resolve("scripts/loop/resolve-dev-loop-startup.mts");
const REPO = "mfittko/dev-loops";
const AC = "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- none\n\n## Simplest design\n\nOne predicate.\n";
const RESULTS = { body: "## 🔬 Grill / refinement results\n\nVerdict: grill-clean.\n\nsimplicity-review: 1 findings, 1 corrected, 0 rejected", createdAt: "2026-11-06T10:00:00Z" };

const unreadable = { stderr: "HTTP 502", exitCode: 1 };
const answer = (value) => ({ stdout: JSON.stringify(value) });
const noLinkedPr = answer({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } } });
const grilled = (comments) => answer({ body: AC, lastEditedAt: null, comments: { nodes: comments } });
const assigned = (...logins) => answer({ assignees: logins.map((login) => ({ login })) });
const prView = (assignees = [], fields = {}) => answer({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: assignees.map((login) => ({ login })), closingIssuesReferences: [], body: "", isDraft: false, ...fields });

function issueEntries({ linkage = noLinkedPr, facts = grilled([RESULTS]), assignees = assigned() } = {}) {
  return [
    { assertArgs: ["api", "graphql", `query=${ISSUE_PARENT_QUERY}`], ...answer({ data: { repository: { issue: { parent: null } } } }) },
    { assertArgs: ["api", "graphql", ".data.repository.issueOrPullRequest"], ...facts },
    { assertArgs: ["api", "graphql"], ...linkage },
    { assertArgs: ["issue", "view", "511", "assignees"], ...assignees },
    { assertArgs: ["issue", "view", "511", "state"], ...answer({ state: "OPEN" }) },
    { assertArgs: ["api", "user"], ...answer({ login: "test-viewer" }) },
    { assertArgs: ["issue", "edit", "511"], stdout: "" },
  ];
}
const prEntries = (view = prView()) => [
  { assertArgs: ["pr", "view", "740"], ...view },
  { assertArgs: ["api", "user"], ...answer({ login: "test-viewer" }) },
  { assertArgs: ["issue", "edit", "740"], stdout: "" },
];

const ISSUE = ["--issue", "511", "--claim"];
const PR = ["--pr", "740", "--claim"];
// name, args, gh entries, options
const ROWS = [
  ["readable issue claim", ISSUE, issueEntries()],
  ["readable issue without --claim", ["--issue", "511"], issueEntries({ assignees: assigned("test-viewer") })],
  ["readable PR claim", PR, prEntries()],
  ["unreadable linkage", ISSUE, issueEntries({ linkage: unreadable })],
  ["unreadable grill facts", ISSUE, issueEntries({ facts: unreadable })],
  ["unreadable assignees", ISSUE, issueEntries({ assignees: unreadable })],
  ["unreadable PR", PR, prEntries(unreadable)],
  ["refused: no clean grill", ISSUE, issueEntries({ facts: grilled([]) })],
  ["refused: foreign assignee", ISSUE, issueEntries({ assignees: assigned("foreign-dev") })],
  ["refused: async start context", PR, prEntries(), { env: { DEVLOOPS_RUN_ID: undefined } }],
  // The Claude harness needs no async run id, so these two reach the later refusal.
  ["refused: main checkout for local implementation", ISSUE, issueEntries(), { mainCheckout: true, env: { CLAUDECODE: "1" } }],
  ["refused: --claim outside a linked worktree", PR, prEntries(), { mainCheckout: true, env: { DEVLOOPS_RUN_ID: undefined, CLAUDECODE: "1" } }],
  ["refused: PR runner claim of another run", PR, prEntries(), { foreignRunner: true }],
  ["refused: closed PR", PR, prEntries(prView([], { state: "CLOSED" }))],
  ["refused: open design spike", ISSUE, issueEntries({ facts: answer({ body: `${AC}\nDesign spike: tmp/spike.md\n`, lastEditedAt: null, comments: { nodes: [RESULTS] } }) })],
  ["refused: closing reference disagreement", PR, [{ assertArgs: ["issue", "view", "5", "assignees"], ...assigned() }, ...prEntries(prView([], { body: "Closes #5" }))]],
  ["refused: assignee write fails", PR, [{ assertArgs: ["issue", "edit", "740"], ...unreadable }, ...prEntries()]],
];

async function startupRow(args, entries, { env: overrides = {}, mainCheckout = false, foreignRunner = false, heartbeat, retrospective = false, crashFirst = false } = {}) {
  return withTempDir(async (root) => {
    initGitFixture(root, { branch: "main", remote: `git@github.com:${REPO}.git` });
    const git = (...gitArgs) => execFileSync("git", gitArgs, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const [kind, number] = [args[0].slice(2), Number(args[1])];
    const lane = resolveWorktreePath({ repoRoot: root, kind, number });
    git("worktree", "add", "-q", "-b", "lane", lane);
    if (foreignRunner) await claimRunnerOwnership({ repo: REPO, pr: number, runId: "other-run", cwd: root });
    const runContextFile = path.join(lane, ".pi", "dev-loop-run-context.json");
    if (heartbeat) {
      await mkdir(path.dirname(runContextFile), { recursive: true });
      await writeFile(runContextFile, JSON.stringify({ runId: "run-a", mintedAt: heartbeat, lastHeartbeatAt: heartbeat }));
    }
    if (retrospective) {
      const mergeCommit = git("rev-parse", "HEAD").trim();
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      await writeFile(path.join(lane, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n  baseBranch: main\n");
      await mkdir(path.join(root, ".pi"), { recursive: true });
      await writeFile(path.join(root, ".pi", "dev-loop-retrospective-checkpoint.json"), JSON.stringify({ state: "complete", identity: { repo: REPO, prNumber: 1, mergeCommit } }));
    }
    const claimOwner = async () => {
      const claim = kind === "pr" ? await loadRunnerCoordinationState({ repo: REPO, pr: number, cwd: root }) : null;
      return (claim?.state ?? claim)?.activeRun?.runId ?? null;
    };
    const attempt = (crash) => withTempDir(async (stubDir) => {
      const stub = await writeGhStub(stubDir, entries, { matchMode: "claims", logCalls: true });
      // The crash: the assignee write kills the command, after its last check and before GitHub has the write.
      if (crash) {
        await rename(stub.ghPath, `${stub.ghPath}-stub`);
        await writeFile(stub.ghPath, `#!/bin/sh\n[ "$1 $2" = "issue edit" ] && { kill -9 $PPID; exit 1; }\nexec "${stub.ghPath}-stub" "$@"\n`, { mode: 0o755 });
      }
      // A git on PATH that records and fails each fetch.
      const fetchLog = path.join(stubDir, "fetch.log");
      const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      await writeFile(path.join(stubDir, "git"), `#!/bin/sh\n[ "$1" = fetch ] && { echo fetch >> "${fetchLog}"; exit 1; }\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
      // The harness of the test run must not decide the harness of the command.
      const inherited = { ...stub.env };
      for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "DEVLOOPS_DETACHED"]) delete inherited[key];
      const env = {
        ...inherited,
        ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined, DEVLOOPS_WORKTREE_BYPASS: undefined, DEVLOOPS_RUN_ID: "run-a", ...overrides }),
      };
      env.PATH = [stubDir, env.PATH].join(path.delimiter);
      if ("DEVLOOPS_RUN_ID" in overrides && overrides.DEVLOOPS_RUN_ID === undefined) delete env.DEVLOOPS_RUN_ID;
      const cwd = mainCheckout ? root : lane;
      const run = await runNode(STARTUP, args, { cwd, env });
      if (crash) return { signal: run.signal, runner: await claimOwner() };
      const output = JSON.parse(run.stdout || run.stderr.trim().split("\n").at(-1));
      const calls = (await readFile(stub.ghLogPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return {
        ...(heartbeat ? { heartbeat: JSON.parse(await readFile(runContextFile, "utf8")).lastHeartbeatAt } : {}),
        ...(retrospective ? { fetched: existsSync(fetchLog) } : {}),
        code: run.code,
        result: [output.ok, output.bundleKind ?? null, output.selectedStrategy ?? null],
        text: (output.error ?? output.nextAction ?? "").replaceAll(root, "<root>").slice(0, 60),
        writes: calls.filter((call) => call[1] === "edit").map((call) => call.slice(0, 3).join(" ")),
        runContext: existsSync(runContextFile),
        runner: await claimOwner(),
      };
    });
    if (crashFirst) return { crashed: await attempt(true), second: await attempt(false) };
    return attempt(false);
  });
}

// The input is one argument: bun passes its done callback to a parameter a short row leaves open.
test.each(ROWS.map(([name, ...input]) => [name, input]))("loop startup: %s", async (name, input) => {
  assert.deepEqual(await startupRow(...input), EXPECTED[name]);
});

test.each([
  ["--no-reconcile", ["--issue", "511", "--no-reconcile"], {}],
  ["the inspection bypass", ["--issue", "511"], { DEVLOOPS_OWNERSHIP_BYPASS: "1" }],
])("loop startup read-only through %s changes no lane file and writes nothing", async (_form, args, env) => {
  const actual = await startupRow(args, issueEntries({ assignees: assigned("test-viewer") }), { env, heartbeat: "2026-01-01T00:00:00.000Z", retrospective: true });
  assert.equal(actual.code, 0);
  assert.equal(actual.heartbeat, "2026-01-01T00:00:00.000Z");
  assert.equal(actual.fetched, false);
  assert.deepEqual(actual.writes, []);
});

test("loop startup without the read-only form fetches the base for the retrospective check", async () => {
  const actual = await startupRow(["--issue", "511"], issueEntries({ assignees: assigned("test-viewer") }), { retrospective: true });
  assert.equal(actual.fetched, true);
});

test("loop startup: a crash between the last check and the assignee write does not block the next start", async () => {
  const actual = await startupRow(PR, prEntries(), { crashFirst: true });
  assert.deepEqual(actual, { crashed: { signal: "SIGKILL", runner: "run-a" }, second: EXPECTED["readable PR claim"] });
});

// Recorded from the unchanged command. Named differences (operator, 2026-12-30): the four rows of a
// refusal that came after the assignee write now record no write.
function row(code, ok, bundleKind, selectedStrategy, text, writes = [], runContext = false, runner = null) {
  return { code, result: [ok, bundleKind, selectedStrategy], text, writes, runContext, runner };
}
const refused = (text) => row(1, false, null, null, text);
const stopped = (text, ...rest) => row(0, true, "needs_reconcile", "none", text, ...rest);
const local = (writes, runContext) => row(0, true, "resolved", "local_implementation", "Run the local implementation strategy for issue #511 (tracke", writes, runContext);
const followup = (runContext) => row(0, true, "resolved", "copilot_pr_followup", "PR #740 is an open, ready PR owned by this loop: a valid sta", ["issue edit 740"], runContext, "run-a");
const noGrill = "Stop and reconcile issue #511, refusing the claim: no clean ";
const EXPECTED = {
  "readable issue claim": local(["issue edit 511"], true),
  "readable issue without --claim": local([], false),
  "readable PR claim": followup(true),
  "unreadable linkage": refused("issueLinkageResolution: linked-PR detection failed for issue"),
  "unreadable grill facts": stopped("Stop and reconcile the failed spec-change read for issue #51"),
  "unreadable assignees": refused("Issue #511 is not claimed by any contributor and --claim was"),
  "unreadable PR": refused("PR #740 could not be read; fail closed — do not guess routin"),
  "refused: no clean grill": stopped(noGrill),
  "refused: foreign assignee": refused("Issue #511 is assigned to foreign-dev, not the current viewe"),
  "refused: async start context": refused("No async context detected. The dev-loop must run within a vi"),
  "refused: main checkout for local implementation": stopped("Local implementation requires worktree isolation. Current di"),
  "refused: --claim outside a linked worktree": stopped("`loop startup --claim` must run from the lane's linked workt"),
  "refused: PR runner claim of another run": stopped("PR mfittko/dev-loops#740 is already owned by run other-run. ", [], true, "other-run"),
  "refused: closed PR": refused("pr_not_open: PR #740 is closed; a coordinator starts only on"),
  "refused: open design spike": refused("open_design_spike: issue #511 has an open design spike (\"tmp"),
  "refused: closing reference disagreement": refused("closing_reference_disagreement: PR #740's body closes #5 but"),
  // The failed write releases the PR runner claim; the run-context file of the lane stays.
  "refused: assignee write fails": row(1, false, null, null, "PR #740 could not be claimed (gh pr edit failed: HTTP 502); ", ["issue edit 740"], true),
};
