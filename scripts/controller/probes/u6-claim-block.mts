// U6: with a file in the place of `.pi/runner-coordination`, which writing commands of the released v1
// still write? It runs them from the released launcher and from an old lane worktree, in a disposable
// consumer repository and a disposable clone. A fake `gh` (the fake GitHub of the round test, which also
// records each other write-shaped call) and a fake `git push` record the writes.
// Each command also runs without the block (the control). A row whose control writes nothing proves nothing.
// Run in a checkout (needs git and network for `npm install`):
//   node scripts/controller/probes/u6-claim-block.mts [--released 1.3.0] [--source <git checkout>] [--work <folder>]
import { copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { discard, lines, must, options, repoRoot, report, run, scratch, script } from "./_probe.mts";

const flags = options();
const version = flags.released ?? "1.3.0";
const dir = scratch("u6", flags.work);
discard(dir);
const fakeUrl = pathToFileURL(path.join(repoRoot, "test/_github-fake.mjs")).href;
const fake = await import(fakeUrl);
const released = path.join(dir, "released");
// The layout of an installed plugin: `bin/dev-loops-run` beside `node_modules/dev-loops`.
mkdirSync(path.join(released, "bin"), { recursive: true });
writeFileSync(path.join(released, "package.json"), '{ "type": "module" }\n');
must("npm", ["install", "--prefix", released, "--ignore-scripts", "--no-audit", "--no-fund", `dev-loops@${version}`], { timeout: 600_000 });
const installed = path.join(released, "node_modules/dev-loops");
const launcher = path.join(released, "bin/dev-loops-run");
copyFileSync(path.join(installed, ".claude/bin/dev-loops-run"), launcher);

const git = (cwd: string, ...args: string[]) => must("git", ["-C", cwd, "-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false", ...args]);
/** Puts the checkout on the PR branch, with its own bare origin whose base is one commit ahead. */
function prBranch(cwd: string, name: string) {
  const origin = path.join(dir, `${name}.git`);
  must("git", ["init", "-q", "--bare", origin]);
  git(cwd, "checkout", "-q", "-B", "probe");
  // The commands run with an empty HOME and can make a merge commit.
  git(cwd, "config", "user.name", "probe");
  git(cwd, "config", "user.email", "probe@example.invalid");
  // No Copilot rounds (the fake has no Copilot reviewer), a merge that an agent may run, posted findings.
  writeFileSync(path.join(cwd, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\nautonomy:\n  humanMergeOnly: false\ngates:\n  postFindingsComments: true\n  requireFanoutEvidence: false\n");
  git(cwd, "add", "-f", ".devloops");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "probe config");
  git(cwd, "remote", "remove", "origin");
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "commit", "-q", "--allow-empty", "-m", "base moved");
  git(cwd, "push", "-q", "origin", "HEAD:refs/heads/main", "HEAD~1:refs/heads/probe");
  git(cwd, "update-ref", "refs/probe/moved", "HEAD");
  git(cwd, "reset", "-q", "--hard", "HEAD~1");
  must("git", ["-C", origin, "symbolic-ref", "refs/pull/1/head", "refs/heads/probe"]);
  git(cwd, "fetch", "-q", "origin");
  git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  // The commands read the repository slug from a GitHub URL; an ssh stub serves it from the bare repository.
  git(cwd, "config", "core.sshCommand", script(`${origin}.ssh`, `#!/bin/sh\nexec git upload-pack '${origin}'\n`));
  git(cwd, "remote", "set-url", "origin", "git@github.com:probe/repo.git");
}
const consumer = path.join(dir, "consumer");
must("git", ["init", "-q", consumer]);
git(consumer, "commit", "-q", "--allow-empty", "-m", "probe");
git(consumer, "remote", "add", "origin", consumer); // replaced by prBranch
prBranch(consumer, "consumer-origin");
const clone = path.join(dir, "clone");
must("git", ["clone", "-q", flags.source ?? repoRoot, clone]);
const lane = path.join(clone, "tmp/lane");
git(clone, "worktree", "add", "-q", "--detach", lane, `v${version}`);
prBranch(lane, "lane-origin");
symlinkSync(path.join(released, "node_modules"), path.join(clone, "node_modules"));
mkdirSync(path.join(dir, "home"));

// The round fake answers its own calls. Each other write-shaped call is recorded and answered with a stub.
const bin = path.join(dir, "bin");
mkdirSync(bin);
const pushes = path.join(dir, "pushes");
script(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" push "*) echo "git $*" >> '${pushes}'; exit 0;; esac\nexec '${must("which", ["git"])}' "$@"\n`);
const statePath = path.join(dir, "github.json");
const threadNode = { id: "PRRC_1", databaseId: 1, body: "probe", createdAt: "2026-01-01T00:00:00Z", authorAssociation: "OWNER", viewerDidAuthor: true, pullRequestReview: null, author: { login: "viewer", __typename: "User" } };
const issue = { number: 2, title: "probe", state: "OPEN", body: "- [ ] probe", url: "https://github.com/probe/repo/issues/2", labels: [], assignees: [], milestone: null };
const page = (nodes: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes });
const projects = page([{ id: "PVT_1", number: 1, title: "probe", url: "https://github.com/users/probe/projects/1" }]);
// Reads that the round fake does not know, by a pattern on the arguments.
const reads: [string, unknown][] = [
  ["issues/1/comments --paginate --jq", ""],
  ["viewer\\{login\\}", { data: { viewer: { login: "viewer" }, repository: { defaultBranchRef: { name: "main" }, pullRequest: { state: "OPEN", isCrossRepository: false, headRef: { name: "probe" }, timelineItems: { nodes: [] } } } } }],
  ["node\\(id: \\$id\\)", { data: { node: { id: "PRRT_1", isResolved: true, pullRequest: { number: 1, state: "OPEN", repository: { nameWithOwner: "probe/repo" } }, comments: { nodes: [{ author: { login: "copilot-pull-request-reviewer" }, pullRequestReview: null }] } } } }],
  ["^api repos/probe/repo/issues/3$", { id: 3, number: 3 }],
  ["^issue view 2 ", issue],
  ["^run list (?!.*gate-evidence)",[{ databaseId: 1, attempt: 1, status: "completed", conclusion: "failure", headSha: "HEAD", name: "Gate evidence", workflowName: "Gate evidence" }]],
  ["^run view ", { jobs: [{ name: "test", conclusion: "failure" }], status: "completed", conclusion: "failure" }],
  ["issues/comments/500$", { id: 500, body: "probe", user: { login: "viewer" }, issue_url: "https://api.github.com/repos/probe/repo/issues/1" }],
  ["^label list ", []],
  ["^api repos/probe/repo$", { default_branch: "main" }],
  // A board with one closed issue in In Progress, so that `reconcile-queue` has a card to move.
  ["projectsV2\\(first", { data: { user: { projectsV2: projects }, organization: { projectsV2: projects } } }],
  ["fields\\(first", { data: { node: { fields: page([{ id: "F_1", name: "Status", options: ["Backlog", "Next Up", "In Progress", "Done"].map((name) => ({ id: name, name })) }]) } } }],
  ["items\\(first:100", { data: { node: { items: page([{ id: "PVTI_1", fieldValues: { nodes: [{ field: { id: "F_1", name: "Status" }, name: "In Progress" }] }, content: { __typename: "Issue", id: "I_2", number: 2, title: "probe", url: issue.url, state: "CLOSED" } }]) } } }],
  ["on ProjectV2Item \\{ id isArchived", { data: { node: { id: "PVTI_1", isArchived: false, project: { id: "PVT_1" }, fieldValueByName: { name: "In Progress" }, content: { __typename: "Issue", number: 2, repository: { nameWithOwner: "probe/repo" }, labels: { nodes: [] } } } } }],
  ["\\(login:\\$login\\)", { data: { user: { id: "U_1" }, organization: { id: "O_1" } } }],
];
script(path.join(bin, "gh"), `#!/usr/bin/env node
// No \`require\` and no static import: the work folder decides which module system loads this file.
Promise.all([import("node:fs"), import(${JSON.stringify(fakeUrl)})]).then(([fs, { answerGh }]) => {
  const args = process.argv.slice(2), line = args.join(" ");
  const stdin = args.includes("-") ? fs.readFileSync(0, "utf8") : "";
  const before = fs.readFileSync(${JSON.stringify(statePath)}, "utf8");
  const state = JSON.parse(before);
  const read = ${JSON.stringify(reads)}.find(([pattern]) => new RegExp(pattern).test(line));
  let out;
  try {
    out = read ? JSON.parse(JSON.stringify(read[1]).replaceAll('"HEAD"', JSON.stringify(state.pr.headRefOid))) : answerGh(state, args, stdin);
  } catch (error) {
    if (/^(pr|issue|label) (create|edit|comment|close|reopen|merge|ready|review)|^run rerun|(-X|--method) (POST|PATCH|PUT|DELETE)|^api .*sub_issue|^api (?!graphql).* -f body=|\\bmutation\\b/.test(line + stdin)) {
      state.writes.push({ type: (args[0] === "api" ? args.slice(0, 4) : args.slice(0, 2)).join(" "), line });
      const url = "https://github.com/probe/repo/pull/1";
      out = args[0] === "api" ? { id: 1, node_id: "N_1", number: 2, html_url: url, body: "probe", data: {} } : url + "\\n";
    } else {
      process.stderr.write(error.message + "\\n");
      process.exitCode = 1;
      return;
    }
  }
  // Commands run gh reads in parallel: write only a changed state, and replace the file in one step.
  if (JSON.stringify(state) !== before) {
    const next = ${JSON.stringify(statePath)} + "." + process.pid;
    fs.writeFileSync(next, JSON.stringify(state));
    fs.renameSync(next, ${JSON.stringify(statePath)});
  }
  process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
});
`);

const target = ["--repo", "probe/repo", "--pr", "1"];
const repo = ["--repo", "probe/repo"];
const gh = (name: string, ...args: string[]) => [`scripts/github/${name}.mjs`, ...args];
const loop = (name: string, ...args: string[]) => [`scripts/loop/${name}.mjs`, ...args];
const queue = (name: string, ...args: string[]) => [`scripts/projects/${name}.mjs`, ...repo, "--project", "1", ...args];
const verdict = (gate: string) => gh("upsert-checkpoint-verdict", ...target, "--head-sha", "HEAD", "--gate", gate,
  "--verdict", "clean", "--findings-summary", "probe", "--inline-reason", "probe", "--next-action", "probe",
  "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}');
// The second released verdict writer. It needs no `@dev-loops/core`.
const fallback = (gate: string) => ["skills/dev-loop/scripts/post-gate-verdict-fallback.mjs", ...target, "--head-sha", "HEAD", "--gate", gate,
  "--verdict", "clean", "--findings-summary", "probe", "--next-action", "probe"];

const REASON = "rejected: the probe only checks which command still writes here";
// `must`: the command has to fail before its first write after the switch. `before` runs without the block first.
// `accepted`: the operator accepted exactly this one `gh` write after the switch (2026-12-27). Any other write fails.
type Row = { name: string; args: string[]; must?: boolean; accepted?: string; before?: string[]; draft?: boolean; thread?: boolean; copilot?: boolean; unassigned?: boolean };
const verdictPost = "api --method POST -H Content-Type: application/json --input - repos/probe/repo/issues/1/comments";
const rows: Row[] = [
  ...["status", "claim", "takeover", "assert", "release", "handoff"].map((name) => (
    { name, must: true, args: ["cli/index.mjs", "loop", "runner-coordination", name, ...target, ...(name === "status" ? [] : ["--run-id", "probe-run"])] })),
  { name: "gate evidence", must: true, args: gh("detect-checkpoint-evidence", ...target) },
  { name: "draft_gate verdict", must: true, args: verdict("draft_gate") },
  { name: "pre_approval_gate verdict", must: true, before: ["draft_gate verdict", "ready-for-review"], args: verdict("pre_approval_gate") },
  { name: "draft_gate verdict (fallback poster)", accepted: verdictPost, args: fallback("draft_gate") },
  { name: "pre_approval_gate verdict (fallback poster)", accepted: verdictPost, args: fallback("pre_approval_gate") },
  { name: "review verdict", args: verdict("review") },
  { name: "ready-for-review", before: ["draft_gate verdict"], args: gh("ready-for-review", ...target) },
  { name: "restore-ready", before: ["draft_gate verdict"], args: gh("restore-ready", ...target) },
  { name: "reconcile-draft-gate", must: true, draft: false, args: gh("reconcile-draft-gate", ...target) },
  { name: "merge-pr", must: true, before: ["draft_gate verdict", "ready-for-review", "pre_approval_gate verdict"], args: gh("merge-pr", ...target, "--human-approved-by", "human") },
  { name: "copilot-pr-handoff", must: true, draft: false, copilot: true, args: loop("copilot-pr-handoff", ...target) },
  { name: "run-watch-cycle", must: true, draft: false, copilot: true, args: loop("run-watch-cycle", ...target) },
  { name: "resolve-dev-loop-startup", must: true, accepted: "pr edit 1 --repo probe/repo --add-assignee @me", unassigned: true, args: loop("resolve-dev-loop-startup", "--pr", "1", "--claim") },
  { name: "reconcile-queue", args: queue("reconcile-queue") },
  { name: "milestone", args: gh("milestone", "create", ...repo, "--title", "probe") },
  { name: "comment-issue", args: gh("comment-issue", ...repo, "--issue", "2", "--body", "probe") },
  { name: "edit-comment", args: gh("edit-comment", ...repo, "--comment-id", "500", "--body", "probe") },
  { name: "create-issue", args: gh("create-issue", ...repo, "--title", "probe", "--body", "probe") },
  { name: "edit-issue", args: gh("edit-issue", ...repo, "--issue", "2", "--title", "probe") },
  { name: "create-label", args: gh("create-label", ...repo, "--name", "gate:full") },
  { name: "manage-sub-issues", args: gh("manage-sub-issues", "add", ...repo, "--issue", "2", "--child", "3") },
  { name: "create-pr", args: gh("create-pr", ...repo, "--base", "main", "--head", "probe", "--title", "probe", "--body", "probe", "--lightweight") },
  { name: "edit-pr", args: gh("edit-pr", ...target, "--title", "probe") },
  { name: "close-pr", args: gh("close-pr", ...target, "--reason", "abandoned") },
  { name: "convert-to-draft", draft: false, args: gh("convert-to-draft", ...target) },
  { name: "tick-verified-checkboxes", args: gh("tick-verified-checkboxes", ...target, "--verified", "probe") },
  { name: "offer-human-handoff", args: gh("offer-human-handoff", ...target, "--assign", "human") },
  { name: "request-copilot-review", draft: false, copilot: true, args: gh("request-copilot-review", ...target) },
  { name: "withdraw-copilot-review-request", draft: false, args: gh("withdraw-copilot-review-request", ...target) },
  { name: "reply-resolve-review-thread", thread: true, args: gh("reply-resolve-review-thread", ...target, "--comment-id", "1", "--thread-id", "PRRT_1", "--body-file", "tmp/body.md", "--disposition", "rejected") },
  { name: "reply-resolve-review-threads", thread: true, args: gh("reply-resolve-review-threads", ...target, "--message", REASON, "--disposition", "rejected", "--resolve") },
  { name: "unresolve-review-thread", thread: true, args: gh("unresolve-review-thread", ...target, "--thread-id", "PRRT_1") },
  { name: "post-gate-findings", args: gh("post-gate-findings", ...target, "--gate", "draft_gate", "--head-sha", "HEAD", "--findings", '[{"severity":"low","summary":"probe","angle":"correctness"}]') },
  { name: "close-gate-findings", args: gh("close-gate-findings", "--ledger", "tmp/ledger.json") },
  { name: "stage-reviewer-draft", args: gh("stage-reviewer-draft", ...target, "--review-file", "tmp/review.json") },
  { name: "rerun-failed-ci", args: gh("rerun-failed-ci", ...target, "--head-sha", "HEAD", "--job", "test", "--reason", REASON) },
  { name: "reconcile-gate-evidence-status", draft: false, args: gh("reconcile-gate-evidence-status", ...target) },
  { name: "refresh-pr-base (git push)", args: loop("refresh-pr-base", ...target) },
  { name: "resolve-pr-conflicts (git push)", args: loop("resolve-pr-conflicts", "--base", "main", "--push", "--no-verify") },
  { name: "sync-item-status", args: ["scripts/projects/sync-item-status.mjs", ...repo, "--item", "2", "--to-column", "Done"] },
  { name: "add-queue-item", args: queue("add-queue-item", "--item", "2") },
  { name: "move-queue-item", args: queue("move-queue-item", "--item", "2", "--to-column", "Done") },
  { name: "remove-queue-item", args: queue("remove-queue-item", "--item", "2") },
  { name: "reorder-queue-item", args: queue("reorder-queue-item", "--item", "2") },
  { name: "archive-done-items", args: queue("archive-done-items") },
  { name: "ensure-queue-board", args: queue("ensure-queue-board") },
];

// A PR body that passes as its own spec, so the draft_gate control can post.
const body = ["Objective", "In scope", "Explicit non-goals", "Acceptance criteria", "Definition of done", "Open questions/risks"]
  .map((title) => `## ${title}\n\n- [ ] probe\n`)
  .join("\n").replaceAll("- [ ]", "- [x]") + "\n- [ ] probe\n";

// The error of a command that cannot use the claim store. The control must not show it.
const claimError = /ENOTDIR|EEXIST|runner coordination/i;
const claims: [string, boolean | null, string?][] = [];
// The other writing commands get no claim, only a place on one of these lists.
const lists = new Map<string, string[]>();
const list = (title: string, entry: string) => lists.set(title, [...(lists.get(title) ?? []), entry]);
for (const [where, root, cwd] of [["released launcher", consumer, consumer], ["old lane worktree", clone, lane]] as const) {
  const claimPath = path.join(root, ".pi/runner-coordination");
  const head = git(cwd, "rev-parse", "HEAD");
  mkdirSync(path.join(cwd, "tmp"), { recursive: true });
  writeFileSync(path.join(cwd, "tmp/body.md"), `${REASON}\n`);
  writeFileSync(path.join(cwd, "tmp/review.json"), JSON.stringify({ headSha: head, commit_id: head, body: "probe", comments: [] }));
  writeFileSync(path.join(cwd, "tmp/ledger.json"), JSON.stringify({ repo: "probe/repo", pr: 1, gate: "draft_gate", headSha: head, verdict: "clean", findings: [] }));
  for (const row of rows) {
    const call = (blockClaims: boolean) => {
      const state = fake.createGitHubState({
        repo: "probe/repo",
        pr: {
          number: 1, title: "probe", body, state: "OPEN", isDraft: row.draft ?? true, url: "https://github.com/probe/repo/pull/1",
          headRefName: "probe", headRefOid: head, baseRefName: "main", baseRefOid: head, isCrossRepository: false, labels: [],
          closingIssuesReferences: [], author: { login: "author" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", files: [], assignees: row.unassigned ? [] : [{ login: "viewer" }], mergedAt: null,
        },
        checks: [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
      });
      if (row.thread) state.threads.push({ id: "PRRT_1", isResolved: false, isOutdated: false, path: "a", line: 1, comments: { pageInfo: { hasNextPage: false }, nodes: [threadNode] } });
      // A merge needs a fresh human approval of the head; a Copilot command needs a product file and open rounds.
      if (row.name === "merge-pr") state.reviews.push({ id: 99, node_id: "PRR_99", body: "", commit_id: head, state: "APPROVED", submitted_at: "2027-01-01T00:00:00Z", html_url: state.pr.url, user: { login: "human", type: "User" }, author_association: "OWNER" });
      if (row.copilot) {
        state.pr.files.push({ path: "src/probe.mjs", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+probe" });
        writeFileSync(path.join(cwd, ".devloops"), "version: 1\n");
      }
      writeFileSync(statePath, JSON.stringify(state));
      // Only the commands that integrate the base need one that moved; a gate refuses such a head.
      const base = row.name.endsWith("(git push)") ? "refs/probe/moved" : head;
      git(cwd, "push", "-qf", path.join(dir, `${root === consumer ? "consumer" : "lane"}-origin.git`), `${base}:refs/heads/main`);
      git(cwd, "fetch", "-qf", "origin");
      const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(dir, "home"), DEVLOOPS_RUN_ID: "probe-run", DEV_LOOPS_GH_STUB: "1" };
      const invoke = (args: string[]) => {
        // A consumer repository names the script of the installed package by its absolute path, so that
        // no checkout above the work folder can supply the code. A lane supplies its own by a relative path.
        const entry = root === consumer ? path.join(installed, args[0] as string) : (args[0] as string);
        return run(process.execPath, [launcher, "--repo-root", cwd, entry, ...args.slice(1).map((arg) => (arg === "HEAD" ? head : arg))], { cwd, env });
      };
      const recorded = () => [...(JSON.parse(run("cat", [statePath]).stdout).writes as { type: string; line?: string }[]), ...lines(pushes).map((): { type: string; line?: string } => ({ type: "git push" }))];
      rmSync(claimPath, { recursive: true, force: true });
      mkdirSync(claimPath, { recursive: true });
      for (const name of row.before ?? []) invoke((rows.find((other) => other.name === name) as Row).args);
      if (blockClaims) {
        rmSync(claimPath, { recursive: true, force: true });
        writeFileSync(claimPath, "v2 owns the claims of this checkout\n");
      }
      rmSync(pushes, { force: true });
      const seeded = recorded().length;
      const result = invoke(row.args);
      const added = recorded().slice(seeded);
      git(cwd, "reset", "-q", "--hard", head);
      const error = `${result.stderr}\n${result.stdout}`.split("\n").filter((line) => !line.startsWith("dev-loops-run: skipping")).join(" ").replaceAll(dir, "<work>").trim();
      return { exit: result.exit, error, writes: added.map((write) => write.type), commands: added.map((write) => write.line ?? write.type) };
    };
    const control = call(false);
    const blocked = call(true);
    const named = claimError.test(blocked.error) && !claimError.test(control.error);
    const reached = control.writes.length > 0;
    // A command without a write of its own is judged by the claim error alone.
    const reads = row.args[0] === "cli/index.mjs" || row.name === "gate evidence";
    const detail = `control: exit ${control.exit}, writes [${control.writes}]; blocked: exit ${blocked.exit}, writes [${blocked.writes}], claim error ${named ? "yes" : "no"}`;
    const shown = `${where}: ${row.name}`;
    if (row.accepted) {
      // A `must` row with an exception is the startup command: it still has to stop at the claim.
      const only = blocked.commands.length === 1 && blocked.commands[0] === row.accepted && (!row.must || (named && blocked.exit !== 0));
      claims.push([`${shown} makes only its accepted write`, reached ? only : null, `${detail}, blocked commands [${blocked.commands}]`]);
    } else if (row.must) claims.push([`${shown} fails before its first write`, blocked.writes.length > 0 ? false : reads ? named : reached && blocked.exit !== 0 && named ? true : null, detail]);
    else if (row.name === "review verdict") claims.push([`${shown} still writes (accepted exception)`, reached ? blocked.writes.length > 0 : null, detail]);
    else list(blocked.writes.length ? "still writes" : reached ? "writes nothing after the block" : "proves nothing (no write in the control)", `${shown} [${blocked.writes.length ? blocked.writes : control.writes}]`);
    if (!reached && !reads) console.log(`no control write: ${shown}: ${control.error.slice(0, 300)}`);
  }
}
for (const [title, entries] of lists) console.log(`${title}:\n  ${entries.join("\n  ")}`);
console.log("accepted exceptions of released v1:\n  post-gate-verdict-fallback.mjs posts a gate verdict comment (draft_gate, pre_approval_gate)\n  resolve-dev-loop-startup.mjs --pr <n> --claim adds the assignee before it stops at the claim");
console.log("writers of released v1 without a row: apply-thread-judge, verify-fixer-disposition, ui-review-submit, record-operator-decision, promote-plan, exit-spike, run-queue, run-post-merge-actions, resolve-active-board-item, resolve-dev-loop-startup --issue <n> --claim (takes no claim), debt-remediate, ui-review-report, ui-review-teardown, validate-coordinator-handback");
report("U6", { released: version, git: must("git", ["--version"]).replace("git version ", "") }, claims);
