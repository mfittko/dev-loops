// loop startup per readable, unreadable and refused input: exit code, structured result,
// the order of the GitHub writes and the lane state the run leaves behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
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
// The issue has the open linked PR 740, which closes no issue.
const linkedPrEntries = () => [
  issueEntries()[0],
  { assertArgs: ["api", "graphql"], ...answer({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ __typename: "ConnectedEvent", createdAt: "2026-01-01T00:00:00Z", subject: { __typename: "PullRequest", number: 740, state: "OPEN", url: `https://github.com/${REPO}/pull/740`, repository: { nameWithOwner: REPO } } }] } } } } }) },
  { assertArgs: ["issue", "view", "511", "body"], ...answer({ body: "" }) },
  ...prEntries(),
];
// node_modules/@dev-loops/core of `checkout` resolves to a directory outside its own packages/core.
async function linkForeignCore(checkout, foreign) {
  await mkdir(path.join(checkout, "packages", "core"), { recursive: true });
  await mkdir(path.join(checkout, "node_modules", "@dev-loops"), { recursive: true });
  await symlink(foreign, path.join(checkout, "node_modules", "@dev-loops", "core"));
}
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
  ["refused: assignee write fails on --issue", ISSUE, [{ assertArgs: ["issue", "edit", "511"], ...unreadable }, ...issueEntries()]],
  ["read-only PR start through --no-reconcile", ["--pr", "740", "--no-reconcile"], prEntries(prView(["test-viewer"]))],
  ["refused: run-context symlink", PR, prEntries(), { setup: async ({ root, lane }) => {
    await mkdir(path.join(lane, ".pi"));
    await symlink(path.join(root, "elsewhere.json"), path.join(lane, ".pi", "dev-loop-run-context.json"));
  } }],
  ["refused: run-context path is not a regular file", PR, prEntries(), { setup: async ({ lane }) => {
    await mkdir(path.join(lane, ".pi", "dev-loop-run-context.json"), { recursive: true });
  } }],
  ["refused: --claim on a closed issue", ISSUE, [{ assertArgs: ["issue", "view", "511", "state"], ...answer({ state: "CLOSED" }) }, ...issueEntries()]],
  ["refused: runner claim state unreadable", PR, prEntries(), { setup: async ({ root }) => {
    const state = path.join(root, ".pi", "runner-coordination", REPO);
    await mkdir(state, { recursive: true });
    await writeFile(path.join(state, "pr-740.json"), "{");
  } }],
  ["refused: git worktree list failed", ISSUE, issueEntries(), { failWorktreeList: true, env: { CLAUDECODE: "1" } }],
  ["refused: checkout outside tmp/worktrees not isolated", ISSUE, issueEntries(), { env: { CLAUDECODE: "1" }, setup: async ({ root, git }) => {
    const outside = `${root}-outside`;
    git("worktree", "add", "-q", "-b", "outside", outside);
    await linkForeignCore(outside, root);
    return outside;
  } }],
  ["refused: unlisted directory under tmp/worktrees", ISSUE, issueEntries(), { env: { CLAUDECODE: "1" }, setup: async ({ root }) => {
    const fake = path.join(root, "tmp", "worktrees", "dev-loops", "fake");
    await mkdir(fake, { recursive: true });
    return fake;
  } }],
  ["refused: core link escapes the worktree", ISSUE, issueEntries(), { env: { CLAUDECODE: "1" }, setup: async ({ root, lane }) => {
    await linkForeignCore(lane, root);
  } }],
  ["refused: unassigned without --claim", ["--issue", "511"], issueEntries()],
  ["refused: unreadable viewer login", ISSUE, [{ assertArgs: ["api", "user"], ...unreadable }, ...issueEntries({ assignees: assigned("someone") })]],
  ["refused: unreadable parent issue", ISSUE, [{ assertArgs: ["api", "graphql", `query=${ISSUE_PARENT_QUERY}`], ...unreadable }, ...issueEntries()]],
  ["refused: invalid Base branch line", ISSUE, issueEntries({ facts: answer({ body: `${AC}\nBase branch: \`a\`\nBase branch: \`b\`\n`, lastEditedAt: null, comments: { nodes: [RESULTS] } }) })],
  ["refused: unreadable PR author", PR, prEntries(prView([], { author: { login: "app/" } }))],
  ["refused: linked PR closes another issue", ISSUE, linkedPrEntries()],
  ["refused: --ux-refine with an open linked PR", ["--issue", "511", "--ux-refine"], linkedPrEntries()],
  ["refused: foreign linked issue", PR, [{ assertArgs: ["issue", "view", "5", "assignees"], ...assigned("foreign-dev") }, ...prEntries(prView([], { body: "Closes #5" }))]],
  ["refused: unreadable linked issue", PR, [{ assertArgs: ["issue", "view", "5", "assignees"], ...unreadable }, ...prEntries(prView([], { body: "Closes #5" }))]],
  ["refused: --repo mismatch", [...ISSUE, "--repo", "other/repo"], issueEntries()],
  ["refused: --repo without an origin remote", [...ISSUE, "--repo", REPO], issueEntries(), { setup: async ({ git }) => { git("remote", "remove", "origin"); } }],
  ["refused: repository not detected", ISSUE, issueEntries(), { setup: async ({ git }) => { git("remote", "remove", "origin"); } }],
  ["refused: config load failure", ISSUE, issueEntries(), { setup: async ({ lane }) => { await writeFile(path.join(lane, ".devloops"), "version: 1\nnoSuchKey: true\n"); } }],
  ["refused: usage", [...ISSUE, "--review"], issueEntries()],
  ["refused: unreadable --input", ["--input", "missing.json"], []],
  ["refused: unreadable --plan-file", ["--plan-file", "missing.md"], []],
  ["refused: unreadable --spike", ["--spike", "missing.md"], []],
  ["refused: --lightweight without light mode", ["--lightweight"], [], { setup: async ({ lane }) => {
    await writeFile(path.join(lane, ".devloops"), "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: false\n    maxFiles: 1\n    maxLines: 1\n");
  } }],
];

async function startupRow(args, entries, { env: overrides = {}, mainCheckout = false, foreignRunner = false, heartbeat, retrospective = false, crashFirst = false, setup, failWorktreeList = false } = {}) {
  return withTempDir(async (root) => {
    initGitFixture(root, { branch: "main", remote: `git@github.com:${REPO}.git` });
    const git = (...gitArgs) => execFileSync("git", gitArgs, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const [kind, number] = args.includes("--pr") ? ["pr", 740] : ["issue", 511];
    const lane = resolveWorktreePath({ repoRoot: root, kind, number });
    git("worktree", "add", "-q", "-b", "lane", lane);
    // `setup` shapes the refusal and may name another directory to start in.
    const setupCwd = await setup?.({ root, lane, git });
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
      if (kind !== "pr") return null;
      const claim = await loadRunnerCoordinationState({ repo: REPO, pr: number, cwd: root }).catch(() => "unreadable");
      return claim === "unreadable" ? claim : (claim?.state ?? claim)?.activeRun?.runId ?? null;
    };
    const attempt = (crash) => withTempDir(async (stubDir) => {
      const stub = await writeGhStub(stubDir, entries, { matchMode: "claims", logCalls: true });
      // The crash: the assignee write kills the command, after its last check and before GitHub has the write.
      if (crash) {
        await rename(stub.ghPath, `${stub.ghPath}-stub`);
        await writeFile(stub.ghPath, `#!/bin/sh\n[ "$1 $2" = "issue edit" ] && { kill -9 $PPID; exit 1; }\nexec "${stub.ghPath}-stub" "$@"\n`, { mode: 0o755 });
      }
      // A git on PATH that records and fails each fetch, and on request the plain `git worktree list`.
      const fetchLog = path.join(stubDir, "fetch.log");
      const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const worktreeList = failWorktreeList ? `[ "$*" = "worktree list" ] && exit 1\n` : "";
      await writeFile(path.join(stubDir, "git"), `#!/bin/sh\n[ "$1" = fetch ] && { echo fetch >> "${fetchLog}"; exit 1; }\n${worktreeList}exec "${realGit}" "$@"\n`, { mode: 0o755 });
      // The harness of the test run must not decide the harness of the command.
      const inherited = { ...stub.env };
      for (const key of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID", "DEVLOOPS_DETACHED"]) delete inherited[key];
      const env = {
        ...inherited,
        ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined, DEVLOOPS_WORKTREE_BYPASS: undefined, DEVLOOPS_RUN_ID: "run-a", ...overrides }),
      };
      env.PATH = [stubDir, env.PATH].join(path.delimiter);
      if ("DEVLOOPS_RUN_ID" in overrides && overrides.DEVLOOPS_RUN_ID === undefined) delete env.DEVLOOPS_RUN_ID;
      const cwd = setupCwd ?? (mainCheckout ? root : lane);
      const run = await runNode(STARTUP, args, { cwd, env });
      if (crash) return { signal: run.signal, runner: await claimOwner() };
      const output = JSON.parse(run.stdout || run.stderr.trim().split("\n").at(-1));
      // A refusal before the first gh call leaves no log.
      const calls = (existsSync(stub.ghLogPath) ? await readFile(stub.ghLogPath, "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return {
        ...(heartbeat ? { heartbeat: JSON.parse(await readFile(runContextFile, "utf8")).lastHeartbeatAt } : {}),
        ...(retrospective ? { fetched: existsSync(fetchLog) } : {}),
        code: run.code,
        result: [output.ok, output.bundleKind ?? null, output.selectedStrategy ?? null],
        // The temp root may print as its realpath, the config failure names the running version, and
        // the worktree refusals share a prefix longer than the slice can tell apart.
        text: (output.error ?? output.nextAction ?? "").replaceAll(await realpath(root), "<root>").replaceAll(root, "<root>").replace(/dev-loops \d\S*/, "dev-loops <version>").replace("Local implementation requires worktree isolation", "worktree").slice(0, 60),
        writes: calls.filter((call) => call[1] === "edit").map((call) => call.slice(0, 3).join(" ")),
        runContext: existsSync(runContextFile),
        runner: await claimOwner(),
      };
    });
    if (crashFirst) return { crashed: await attempt(true), second: await attempt(false) };
    try {
      return await attempt(false);
    } finally {
      await rm(`${root}-outside`, { recursive: true, force: true });
    }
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

// The rows of the first commit (51ec40114) were recorded from the command before the change. The
// later rows were compared with the command of 51ec40114. Named differences (operator, 2026-12-30):
// every refusal that came after the old write point now records no write. These are the async start
// context, each worktree refusal, --claim outside a linked worktree, both run-context path refusals
// and a PR runner claim that another run holds or that cannot be read or written.
// The assignee is now written last, so a failed assignee write leaves the run-context file of the lane.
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
  "refused: main checkout for local implementation": stopped("worktree. Current directory is the main git checkout (<root>"),
  "refused: --claim outside a linked worktree": stopped("`loop startup --claim` must run from the lane's linked workt"),
  "refused: PR runner claim of another run": stopped("PR mfittko/dev-loops#740 is already owned by run other-run. ", [], true, "other-run"),
  "refused: closed PR": refused("pr_not_open: PR #740 is closed; a coordinator starts only on"),
  "refused: open design spike": refused("open_design_spike: issue #511 has an open design spike (\"tmp"),
  "refused: closing reference disagreement": refused("closing_reference_disagreement: PR #740's body closes #5 but"),
  // The failed write releases the PR runner claim; the run-context file of the lane stays.
  "refused: assignee write fails": row(1, false, null, null, "PR #740 could not be claimed (gh pr edit failed: HTTP 502); ", ["issue edit 740"], true),
  "refused: assignee write fails on --issue": row(1, false, null, null, "Issue #511 could not be claimed (gh issue edit failed: HTTP ", ["issue edit 511"], true),
  "read-only PR start through --no-reconcile": row(0, true, "resolved", "copilot_pr_followup", "PR #740 is an open, ready PR owned by this loop: a valid sta"),
  "refused: run-context symlink": stopped("`loop startup --claim` refused: run-context path <root>/tmp/"),
  // runContext is the directory that the setup put at the file path.
  "refused: run-context path is not a regular file": row(1, false, null, null, "run-context path <root>/tmp/worktrees/dev-loops/pr-740/.pi/d", [], true),
  "refused: --claim on a closed issue": refused("Issue #511 is not claimed by any contributor and --claim was"),
  "refused: runner claim state unreadable": row(1, false, null, null, "Failed to acquire runner coordination state lock for '<root>", [], true, "unreadable"),
  "refused: git worktree list failed": stopped("worktree but git worktree list failed. Verify the repository"),
  "refused: checkout outside tmp/worktrees not isolated": stopped("worktree. Current directory is outside tmp/worktrees/ and it"),
  "refused: unlisted directory under tmp/worktrees": stopped("worktree. Current directory is under tmp/worktrees/ but is n"),
  "refused: core link escapes the worktree": stopped("worktree. node_modules/@dev-loops/core in this worktree reso"),
  "refused: unassigned without --claim": refused("Issue #511 is not claimed by any contributor; fail closed — "),
  "refused: unreadable viewer login": refused("Unable to resolve the current GitHub viewer login (gh api us"),
  "refused: unreadable parent issue": refused("gh command failed: Command failed: gh api graphql -f query=q"),
  "refused: invalid Base branch line": refused("base_branch_line_invalid: issue #511 needs at most one `Base"),
  "refused: unreadable PR author": refused("PR #740 author could not be read; fail closed — do not guess"),
  "refused: linked PR closes another issue": refused("issue #511 is linked to PR #740, but that PR closes no issue"),
  "refused: --ux-refine with an open linked PR": refused("--ux-refine refused: issue #511 already has open linked PR #"),
  "refused: foreign linked issue": refused("PR #740's linked issue #5 is assigned to foreign-dev, not th"),
  "refused: unreadable linked issue": refused("PR #740's linked issue #5 could not be read; fail closed — d"),
  "refused: --repo mismatch": refused("--repo other/repo does not match the resolved repository mfi"),
  "refused: --repo without an origin remote": refused("cannot resolve the repository slug from origin"),
  "refused: repository not detected": refused("Repo auto-detection failed. Set origin remote or use --input"),
  "refused: config load failure": stopped("Stop. dev-loops <version> could not load .devloops (config_l"),
  "refused: usage": refused("--review is only valid with --pr <n> (rejected with --issue,"),
  "refused: unreadable --input": refused("ENOENT: no such file or directory, open '<root>/tmp/worktree"),
  "refused: unreadable --plan-file": refused("Plan file is missing or unreadable: <root>/tmp/worktrees/dev"),
  "refused: unreadable --spike": refused("Spike file is missing or unreadable: <root>/tmp/worktrees/de"),
  "refused: --lightweight without light mode": refused("--lightweight without --issue (issue-less PR-first) requires"),
};
