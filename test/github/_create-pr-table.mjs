// One row for each refusal of `pr create`, for its successes and for a lost answer. `expect` is what one
// run shows: exit code, refusal or printed lines, and the GitHub calls in order (`create` is the write).
import { SPIKE_PR_MARKER } from "../../scripts/github/_spike-pr-marker.mts";

export const BASE = ["--repo", "owner/repo", "--base", "main", "--head", "feature", "--title", "t"];
const row = (name, extra, expect, rest = {}) => ({ name, argv: [...BASE, ...extra], expect, ...rest });
const text = (body, extra = []) => ["--body", body, ...extra];
const headed = (head) => BASE.map((arg) => (arg === "feature" ? head : arg));
const based = (base) => BASE.map((arg) => (arg === "main" ? base : arg));
const BOARD = "version: 1\ntracker:\n  board:\n    number: 7\n";
const LINKED = { prs: [{ number: 7, linked: true }] };
const OTHER_PR = "Follow-up to https://github.com/owner/repo/pull/12";
const SPIKE = { "spike.md": "## Question\nq\n\n## Approach\na\n\n## Findings\nf\n" };

// --- refusals ---
const HINT = "run with --help for usage";
const failed = (refusal, calls = [], exit = 1) => ({ exit, refusal, calls });
const refused = (error, calls, extra = {}) => failed({ error, hint: HINT, ...extra }, calls);
const coded = (code, detail, extra = {}) => refused(`${code}: ${detail}`, [], { code, ...extra });
const BOOLEAN = (flag) => `${flag} is a boolean flag: pass it bare (${flag}) or as ${flag}=false, never a space-separated value`;
const NOT_A_NUMBER = "--issue must be a positive integer";
const REPLACEMENT = "(the existing open linked PR being replaced)";
const SPIKE_FILE = "--spike-file requires a readable spike findings file with non-empty Question, Approach and Findings sections";
const SUPPORTED = "--assignee, --base, --body, --body-file, --head, --label, --milestone, --project, --reviewer, --repo, --title, --fill, --fill-verbose, --fill-first, --draft, --no-maintainer-edit, --dry-run, --issue, --spike-file, --allow-replacement-pr, --lightweight, --allow-cross-issue, --allow-empty-body, --help";
const unsupported = (given) => failed({
  error: `Unknown argument: ${given} (supported options: ${SUPPORTED})`,
  recovery: `Rerun without ${given} and any value given with it; run the script with --help to list the accepted flags.`,
  hint: HINT,
}, [], 2);
const CONFIG_ERROR = '.devloops: Invalid config file (tried YAML and JSON): JSON Parse error: Unexpected identifier "version"';
const CONFIG_REMEDY = "Fix or remove the named settings file, then run the command again.";
const SOURCED = "ADR-TRIPWIRE-STANDING-WAIVER: --fill/--fill-verbose/--fill-first/--template/--recover/--editor/--web source the body outside this wrapper, so a waiver line cannot be ruled out; remove the flag and pass --body or --body-file instead";
const MISMATCH = (closed) => `CLOSING-REF-BRANCH-MISMATCH: the body closes #${closed} but the branch resolves to issue #5 — refusing a mismatched closing reference (pass --allow-cross-issue to record a deliberate cross-issue reference)`;
const REVIEW_MISSING = "no pre-pr-review record covers branch head <sha> (a record for an older head counts only when later changes touch docs and tests only) (PRE-PR-BEFORE-FIRST-PUSH). Record the review with: dev-loops loop pre-pr-review --verdict <clean|findings_fixed> --disposition <none|all_applied|rationale_recorded> (--body-file <file> --issue <n> | --no-linked-issue) [--rationale-file <file>, required with rationale_recorded]; --no-linked-issue is refused when the checked-out branch names an issue ([<prefix>/]issue-<n>[-<slug>])";
const fetchError = (base, stderr) => `cannot fetch origin ${base}: Command failed: git fetch -- origin +refs/heads/${base}:refs/remotes/origin/${base}\n${stderr}\n`;
const SANDBOX = "error: cannot open '/r/.git/worktrees/w/FETCH_HEAD': Operation not permitted";
const SANDBOX_REMEDY = 'operator: in the Codex config, set sandbox_workspace_write.writable_roots to ["<repo>/.git","<repo>/.git/worktrees/<name>"], then start a new Codex session and rerun this command. The second path is needed once per worktree, and only when the session starts in that worktree. With this setting, a sandboxed Codex session can also change the Git hooks and the Git configuration of the repository.';
const linkedPr = (number) => `FACADE-LINKED-PR-SINGLE-ARTIFACT: issue #5 already has an open linked PR #${number} (https://github.com/owner/repo/pull/${number}) — refusing to open a duplicate. Pass --allow-replacement-pr ${number} to record a deliberate replacement.`;

// --- calls ---
const ISSUE_BODY = ["issue view", "body"];
const ISSUE_LABELS = ["issue view", "labels"];
const LINKED_READ = ["linked PR read"];
const create = (body, ...extra) => ["create", ...BASE, "--body", body, "--draft", ...extra];
const edit = (...flags) => ["edit", "1", "--repo", "owner/repo", ...flags];
const ASSIGN = edit("--add-assignee", "@me");
/** The create and its follow-up writes, in order. */
const created = (body, ...more) => [create(body), ASSIGN, ...more];
const createdWithoutBody = created("");
/** The read of the open pull requests after a lost answer. */
const LIST = ["list", "--repo", "owner/repo", "--state", "open", "--head", "feature"];

// --- printed lines ---
const URL = "https://github.com/owner/repo/pull/1";
const CHECK_REPAIRS = "Check each unconfirmed value on owner/repo#1 in GitHub, including project membership. Repair only values you verify are missing. Omit present or uncertain values from combined commands. If you cannot verify a value, leave it unconfirmed and do not retry it. Repairs:";
const FAILED_ASSIGNMENT = `Do not rerun pr create. Landed: the pull request. Not landed: assignee @me. ${CHECK_REPAIRS} \`edit-pr.mjs --repo owner/repo --pr 1 --add-assignee @me\`.`;
const LABEL_FALLBACK = "if edit-issue.mjs refuses the command, the operator adds all still-missing labels in the GitHub UI";
const SKIP = "[create-pr] changelog completeness check skipped: changelog.required is not set (LIFECYCLE-CHANGELOG-COMPLETENESS)";
const SPEC_WARNING = "[create-pr] warning: tracker-backed PR body fails the PR-description contract (validate-pr-body-spec: missing_objective, missing_in_scope, missing_explicit_non_goals); the ready flip refuses until the body independently carries Objective, In scope, Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #5/Fixes #5 reference (or a Refs #5 [slice: <id>] line). Recovery: run `dev-loops-run --repo-root <checkout> cli/index.mjs pr edit --repo <owner/name> --pr <n> --body-file <file>` so the body carries the sections named in the error (skeleton: skills/dev-loop/templates/pr-body.md), then rerun the ready flip";
const RENDERED = "Closes #5\n\n## Acceptance criteria\n\n- [ ] it works\n\n## Definition of done\n\n- [ ] tests pass\n";
const flat = (calls) => calls.flatMap((call) => (Array.isArray(call[0]) ? call : [call]));
const printed = (calls, { exit = 0, stderr = [SKIP], stdout = [URL] } = {}) => ({ exit, stderr, ...(stdout.length ? { stdout } : {}), calls: flat(calls) });
const WRITES = ["create", "edit"];
/** What `--dry-run` prints for the fields of the recorded writes. */
function dryText(calls) {
  const values = (name, of) => of.flatMap((call) => call.flatMap((word, index) => (word === name ? [call[index + 1]] : [])));
  const writes = flat(calls).filter((call) => WRITES.includes(call[0]));
  const labels = values("--add-label", writes);
  return [
    "Would have created a Pull Request with:", "title:\tt", "draft:\ttrue", "base:\tmain", "head:\tfeature",
    ...(labels.length ? [`labels:\t${labels.join(", ")}`] : []), "assignees:\t@me", "maintainerCanModify:\ttrue", "body:",
    ...values("--body", writes).at(-1).split("\n").filter(Boolean),
  ];
}
/** The dry run of a run: the same reads, no write. */
const dryRun = (calls, options = {}) => printed(flat(calls).filter((call) => !WRITES.includes(call[0])), { stdout: dryText(calls), ...options });
const bothRuns = (calls, stderr = [SKIP]) => ({ live: printed(calls, { stderr }), dry: dryRun(calls, { stderr }) });
const tracked = bothRuns([ISSUE_BODY, LINKED_READ, created(RENDERED)], [SKIP, SPEC_WARNING]);
const LOST = "pull request create failed: GraphQL: Something went wrong while executing your query. Read the open pull requests of branch feature of owner/repo before a retry: the pull request may exist.";
const lostError = { error: LOST, recovery: "Read the open pull requests of branch feature of owner/repo before a retry: the pull request may exist." };
/** A lost answer: the dry run writes nothing, so it succeeds. */
const lost = (name, gh) => row(name, text("x"), { exit: 1, refusal: lostError, stderr: [SKIP], calls: [create("x"), LIST] },
  { gh, dry: dryRun(created("x")) });

const onBranch = BASE.filter((arg) => arg !== "--head" && arg !== "feature");
const reviewRefused = (name, head, detail) => ({ name, argv: [...headed(head), ...text("x")], expect: coded("pre_pr_review_missing", `${detail} (PRE-PR-BEFORE-FIRST-PUSH)${REVIEW_MISSING.split("(PRE-PR-BEFORE-FIRST-PUSH)")[1]}`) });
const sourced = (flag, extra = []) => row(`${flag} without a body`, [flag, ...extra], refused(SOURCED));
const DIFF = "-c color.ui=false -c color.diff=false -c core.pager=cat -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.renames=true -c diff.algorithm=myers -c diff.context=3 -c core.abbrev=12 -c core.autocrlf=false -c core.quotePath=false diff --no-ext-diff --unified=0 --no-color origin/main...refs/heads/feature";
/** A git that exits 128 for the one command that holds `match`. */
const failingGit = (name, match, command) => row(name, text("x"), failed({ error: `Command failed: git ${command}` }), { gitShim: `case " $* " in *"${match}"*) exit 128;; esac` });
const bodyFile = (name, content, error) => row(name, ["--body-file", "body.md"], failed({ error }), { files: { "body.md": content } });

export const ROWS = [
  reviewRefused("local and origin name different commits", "diverged", "local diverged and origin/diverged name different commits, so the PR content is not the reviewed local head"),
  reviewRefused("branch head that cannot be resolved", "nope", "cannot resolve the branch head nope from git; run git fetch origin and retry"),
  failingGit("failed comment discipline diff", " --unified=0 ", DIFF),
  failingGit("failed commit id read", " rev-parse --verify HEAD^{commit} ", "rev-parse --verify HEAD^{commit}"),
  failingGit("failed git probe of --head", " --quiet refs/heads/feature^{commit} ", "rev-parse --verify --quiet refs/heads/feature^{commit}"),
  bodyFile("empty body file", " \n", "--body-file body.md is empty"),
  bodyFile("null body file", "null\n", "--body-file body.md is only `null`; a failed read written back would wipe the body. Pass --allow-empty-body to write it anyway."),
  row("--web", text("x", ["--web"]), refused(SOURCED)),
  row("--template", text("x", ["--template", "pr.md"]), refused(SOURCED)),
  sourced("--fill-verbose"),
  sourced("--fill-first"),
  row("bare --", text("x", ["--"]), unsupported("--")),
  { name: "closing reference against the current branch issue", checkout: "issue-5-x", argv: [...onBranch, ...text("Closes #6")], expect: refused(MISMATCH(6)) },
  {
    name: "rendered closing reference against the current branch issue", checkout: "issue-5-x", argv: [...onBranch, ...text("Closes #5")],
    expect: refused(MISMATCH(9), [ISSUE_BODY]),
    gh: { issueBody: "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| the change fixes #9 | a test pins it |\n" },
  },
  row("Refs slice on a matrix without a Slice column", text("Refs #5 [slice: z]"), refused('derivePrChecklistsFromIssueMatrix: the PR names slice "z" but the issue matrix has no Slice column. Recovery: add or fix the Slice cell with `issue edit`, or fix the `[slice: <id>]` line in the --body-file and rerun `pr create`', [ISSUE_BODY])),
  row("space value of --allow-cross-issue", text("x", ["--allow-cross-issue", "yes"]), refused(BOOLEAN("--allow-cross-issue"))),
  row("space value of --allow-empty-body", text("x", ["--allow-empty-body", "yes"]), refused(BOOLEAN("--allow-empty-body"))),
  row("--issue without a value", text("x", ["--issue"]), refused(NOT_A_NUMBER)),
  row("--issue that is no number", text("x", ["--issue", "abc"]), refused(NOT_A_NUMBER)),
  row("empty --allow-replacement-pr", text("x", ["--allow-replacement-pr="]), refused(`--allow-replacement-pr requires a positive integer PR number ${REPLACEMENT}`)),
  row("--allow-replacement-pr that is no number", text("x", ["--allow-replacement-pr", "x1"]), refused(`--allow-replacement-pr must be a positive integer PR number ${REPLACEMENT}`)),
  row("string option without a value", text("x", ["--label"]), refused("--label requires a value")),
  row("unreadable spike file", text("x", ["--spike-file", "missing.md"]), refused(SPIKE_FILE)),
  row("spike file without its sections", text("x", ["--spike-file", "spike.md"]), refused(SPIKE_FILE), { files: { "spike.md": "## Question\nq\n" } }),
  row("unsupported option", text("x", ["--bogus"]), unsupported("--bogus")),
  row("positional argument", text("x", ["extra"]), unsupported("extra")),
  row("--help with a value", text("x", ["--help=true"]), unsupported("--help=true")),
  row("broken settings file", text("x"), failed({
    error: `config_load_failed: invalid dev-loops config: ${CONFIG_ERROR} (CONFIG-LOAD-FAIL-CLOSED). ${CONFIG_REMEDY}`,
    code: "config_load_failed",
    configError: { reason: "config_load_failed", errors: [CONFIG_ERROR], unknownKeys: [], checkoutVersion: null },
    recovery: CONFIG_REMEDY,
  }), { files: { ".devloops": "version: [\n" } }),
  row("--ready", text("x", ["--ready"]), refused("create-pr rejects --ready; open the PR as draft first, then run `scripts/github/ready-for-review.mjs` after the draft gate is satisfied")),
  { name: "empty --base", argv: [...based(""), ...text("x")], expect: refused("--base requires a non-empty literal branch name (omit the flag to use the default)") },
  row("--body with --body-file", text("x", ["--body-file", "body.md"]), refused("--body and --body-file are mutually exclusive; pass only one")),
  row("unreadable body file", ["--body-file", "missing.md"], failed({ error: "ENOENT: no such file or directory, open 'missing.md'" })),
  row("empty body", text(" "), failed({ error: "--body is empty" })),
  row("null body", text("null"),failed({ error: "--body is only `null`; a failed read written back would wipe the body. Pass --allow-empty-body to write it anyway." })),
  row("--recover", text("x", ["--recover", "saved"]), refused("ADR-TRIPWIRE-STANDING-WAIVER: --recover loads a saved body that this wrapper cannot check, even with --body or --body-file; remove --recover")),
  row("--editor", text("x", ["--editor"]), refused(SOURCED)),
  row("--fill without a body", ["--fill"], refused(SOURCED)),
  row("spike marker without --spike-file", text(SPIKE_PR_MARKER), refused("the body carries the spike no-merge marker line; it is stamped only by --spike-file (ADR 0293)")),
  row("waiver line in the body", text("adr-tripwire:allow because"), refused("ADR-TRIPWIRE-STANDING-WAIVER: refusing to create a PR body that adds, changes or removes an `adr-tripwire:allow` line. No agent hand-writes a waiver marker. Add a decision record instead. An operator who writes a waiver by hand does so in the GitHub UI.")),
  row("--issue without a closing reference", text("x", ["--issue", "5"]), refused("--issue 5 requires a closing reference (Closes #5, Fixes #5 or Refs #5 [slice: <id>]) in --body/--body-file, but none was found — a closing keyword is what makes GitHub auto-close the linked issue on merge")),
  row("--issue with another closing reference", text("Closes #6", ["--issue", "5"]), refused("--issue 5 requires the closing reference to match, but the body closes or refs #6 — refusing a mismatched closing reference")),
  row("--issue with a second closing reference", text("Closes #5\nCloses #6", ["--issue", "5"]), refused(MISMATCH(6))),
  { name: "closing reference against the branch issue", argv: [...headed("issue-5-x"), ...text("Closes #6")], expect: refused(MISMATCH(6)) },
  { name: "head without a pre-PR review record", argv: [...headed("unreviewed"), ...text("x")], expect: coded("pre_pr_review_missing", REVIEW_MISSING) },
  { name: "base that is no literal branch name", argv: [...based("main~1"), ...text("x")], expect: refused("--base requires a literal branch name (no options, refspecs or revision syntax)") },
  { name: "base fetch failure", argv: [...based("nope"), ...text("x")], expect: coded("base_fetch_failed_before_pr", fetchError("nope", "fatal: couldn't find remote ref refs/heads/nope")) },
  row("base fetch denied by the sandbox", text("x"), coded("base_fetch_failed_before_pr", fetchError("main", SANDBOX), { recovery: SANDBOX_REMEDY }), {
    gitShim: `if [ "$1" = fetch ]; then echo "${SANDBOX}" >&2; exit 255; fi`,
  }),
  {
    name: "head that resolves to no branch", argv: [...headed("nope"), ...text("x")], seams: { validatePrePrReview: async () => ({ ok: true }) },
    expect: coded("head_unresolvable", "cannot resolve --head nope locally or as origin/nope; run `git fetch origin` and retry"),
  },
  row("failed git probe of the base", text("x"), failed({ error: "Command failed: git rev-parse --verify --quiet origin/main^{commit}" }), {
    gitShim: 'if [ "$3" = --quiet ] && [ "$4" = "origin/main^{commit}" ]; then exit 128; fi',
  }),
  { name: "tracker-backed without --repo", argv: [...BASE.slice(2), ...text("Closes #5")], expect: refused("a tracker-backed PR (issue 5) needs --repo to read the issue and render the Acceptance criteria and Definition of done sections. Recovery: rerun `pr create` with --repo <owner/name>") },
  row("failed issue read", text("Closes #5"), refused("cannot read issue 5 to render the Acceptance criteria and Definition of done sections: gh command failed: no issue. Recovery: check `gh auth status` and the issue number, then rerun.", [ISSUE_BODY]), { gh: { issueFail: true } }),
  row("slice id that no Slice cell names", text("Refs #5 [slice: z]"), refused('derivePrChecklistsFromIssueMatrix: no Slice cell of the issue matrix names slice "z". Recovery: add or fix the Slice cell with `issue edit`, or fix the `[slice: <id>]` line in the --body-file and rerun `pr create`', [ISSUE_BODY]), {
    gh: { issueBody: "## AC / DoD matrix\n\n| Slice | Criterion | Evidence |\n|---|---|---|\n| s1 | works | tests |\n" },
  }),
  row("issue matrix that adds another closing reference", text("Closes #5", ["--issue", "5"]), refused(MISMATCH(9), [ISSUE_BODY]), {
    gh: { issueBody: "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| the change fixes #9 | a test pins it |\n" },
  }),
  row("failed linked PR read", text("Closes #5"), refused("FACADE-LINKED-PR-SINGLE-ARTIFACT: could not verify whether issue #5 already has an open linked PR because the GitHub API was unavailable (api down) — refusing on ambiguity (fail closed).", [ISSUE_BODY, LINKED_READ]), { gh: { linkedFail: true } }),
  row("open linked PR", text("Closes #5"), refused(linkedPr(7), [ISSUE_BODY, LINKED_READ]), { gh: LINKED }),
  row("--allow-replacement-pr that names another PR", text("Closes #5", ["--allow-replacement-pr", "9"]), refused(linkedPr(7), [ISSUE_BODY, LINKED_READ]), { gh: LINKED }),
  row("failed create", text("x"), printed([create("x")], { exit: 1, stderr: [SKIP, "pull request create failed: boom"], stdout: [] }), { gh: { create: "fail" }, dry: dryRun(created("x")) }),

  row("success", text("x"), bothRuns([created("x")]).live, { dry: dryRun(created("x")) }),
  row("success without a body", [], bothRuns([createdWithoutBody]).live, { dry: dryRun(createdWithoutBody) }),
  row("success with --body-file", ["--body-file", "body.md"], bothRuns([created("from the file\n")]).live, { dry: dryRun(created("from the file\n")), files: { "body.md": "from the file\n" } }),
  row("success of a tracker-backed PR with the second-model label", text("Closes #5", ["--issue", "5"]),
    printed([ISSUE_BODY, LINKED_READ, ISSUE_LABELS, created(RENDERED, edit("--add-label", "gate:adversarial"))], { stderr: [SKIP, SPEC_WARNING] }),
    { gh: { labels: ["gate:adversarial"] }, dry: dryRun([ISSUE_BODY, LINKED_READ, ISSUE_LABELS, ...created(RENDERED, edit("--add-label", "gate:adversarial"))], { stderr: [SKIP, SPEC_WARNING] }) }),
  row("success after a failed label read", text("Closes #5", ["--issue", "5"]),
    printed([ISSUE_BODY, LINKED_READ, ISSUE_LABELS, created(RENDERED)], { stderr: [SKIP, SPEC_WARNING, "[create-pr] warning: could not read the labels of issue 5 (no labels); creating the PR without gate:adversarial. Only the operator adds that label."] }),
    { gh: { labelsFail: true }, dry: dryRun([ISSUE_BODY, LINKED_READ, ISSUE_LABELS, ...created(RENDERED)], { stderr: [SKIP, SPEC_WARNING, "[create-pr] warning: could not read the labels of issue 5 (no labels); creating the PR without gate:adversarial. Only the operator adds that label."] }) }),
  row("success of a replacement PR", text("Closes #5", ["--allow-replacement-pr", "7"]),
    printed([ISSUE_BODY, LINKED_READ, created(RENDERED)], { stderr: ["[create-pr] FACADE-LINKED-PR-SINGLE-ARTIFACT: opening replacement PR, replacing linked PR #7 for issue #5.", SKIP, SPEC_WARNING] }),
    { gh: LINKED, dry: dryRun([ISSUE_BODY, LINKED_READ, ...created(RENDERED)], { stderr: ["[create-pr] FACADE-LINKED-PR-SINGLE-ARTIFACT: opening replacement PR, replacing linked PR #7 for issue #5.", SKIP, SPEC_WARNING] }) }),
  row("success of a spike PR", text("x", ["--spike-file", "spike.md"]), bothRuns([created(`x\n\n${SPIKE_PR_MARKER}\n`)]).live,
    { files: SPIKE, dry: dryRun(created(`x\n\n${SPIKE_PR_MARKER}\n`)) }),
  row("success of a tracker-backed spike PR", text("Closes #5", ["--spike-file", "spike.md"]),
    printed([ISSUE_BODY, LINKED_READ, created(`${RENDERED}\n\n${SPIKE_PR_MARKER}\n`)], { stderr: [SKIP, SPEC_WARNING] }),
    { files: SPIKE, dry: dryRun([ISSUE_BODY, LINKED_READ, ...created(`${RENDERED}\n\n${SPIKE_PR_MARKER}\n`)], { stderr: [SKIP, SPEC_WARNING] }) }),
  // The body links another PR: a dry run must not take its number for the board step.
  row("success that enqueues a lightweight PR", text(OTHER_PR, ["--lightweight"]),
    printed([created(OTHER_PR), ["board add"], ["board status"]], { stdout: [URL, '{"board":{"enqueued":true,"itemId":"PVTI_1","prNumber":1,"status":"In Progress","alreadyPresent":false}}'] }),
    { files: { ".devloops": BOARD }, dry: dryRun(created(OTHER_PR), { stderr: [SKIP, "[create-pr] Board note: PR not enqueued (pr-number-not-parsed)."], stdout: [...dryText(created(OTHER_PR)), '{"board":{"enqueued":false,"reason":"pr-number-not-parsed"}}'] }) }),
  row("success of a lightweight PR without a body", ["--lightweight"],
    printed([createdWithoutBody], { stderr: [SKIP, "[create-pr] Board note: PR not enqueued (body-not-provided)."], stdout: [URL, '{"board":{"enqueued":false,"reason":"body-not-provided"}}'] }),
    { files: { ".devloops": BOARD }, dry: dryRun(createdWithoutBody, { stderr: [SKIP, "[create-pr] Board note: PR not enqueued (body-not-provided)."], stdout: [...dryText(createdWithoutBody), '{"board":{"enqueued":false,"reason":"body-not-provided"}}'] }) }),

  row("lost answer, the PR exists", text("x"),
    printed([create("x"), LIST, ASSIGN], { stderr: [SKIP, "[create-pr] read-back: the answer of the create was lost, but PR #1 exists for feature; treating the create as landed."] }),
    { gh: { create: "lost" }, dry: dryRun(created("x")) }),
  lost("lost answer, no PR", { create: "lost-unlanded" }),
  lost("lost answer, failed PR list", { create: "lost", list: "fail" }),
  row("repeated call after a lost answer, tracker-backed", text("Closes #5"), {
    exit: 1,
    refusal: lostError,
    stderr: [SKIP, SPEC_WARNING],
    calls: flat([ISSUE_BODY, LINKED_READ, create(RENDERED), LIST]),
  }, {
    gh: { create: "lost", list: "fail" },
    dry: tracked.dry,
    again: { gh: {}, expect: refused(linkedPr(1), [ISSUE_BODY, LINKED_READ]), dry: tracked.dry },
  }),
  row("repeated call after a lost answer, no issue", text("x"), {
    exit: 1,
    refusal: lostError,
    stderr: [SKIP],
    calls: [create("x"), LIST],
  }, {
    gh: { create: "lost", list: "fail" },
    dry: dryRun(created("x")),
    again: {
      gh: {},
      expect: printed([create("x"), ["open list"]], { exit: 1, stderr: [SKIP, 'a pull request for branch "feature" into branch "main" already exists: https://github.com/owner/repo/pull/1'], stdout: [] }),
      dry: dryRun(created("x")),
    },
  }),
  row("every metadata flag", text("x", ["--assignee", "u", "--label", "a,b", "--milestone", "v1", "--reviewer", "u", "--project", "Queue", "--no-maintainer-edit"]),
    printed([create("x", "--no-maintainer-edit"), edit("--add-assignee", "u"), edit("--add-label", "a", "--add-label", "b"), edit("--milestone", "v1"), ["review request"], ["board add"]]),
    { dry: printed([], { stdout: ["Would have created a Pull Request with:", "title:\tt", "draft:\ttrue", "base:\tmain", "head:\tfeature", "labels:\ta, b", "reviewers:\tu", "assignees:\tu", "milestones:\tv1", "projects:\tQueue", "maintainerCanModify:\tfalse", "body:", "x"] }) }),
  row("failed write after the create", text("x"), { exit: 1, stderr: [SKIP], calls: created("x"), refusal: {
    error: "PR #1 was created (https://github.com/owner/repo/pull/1), but the write of its labels, assignees and milestone failed: edit failed: no edit",
    recovery: FAILED_ASSIGNMENT,
  } }, { gh: { edit: "fail" }, dry: dryRun(created("x")) }),
  ...[
    ["assignee", created("x"), "", ". Unconfirmed: assignee @me. Not landed: label a, label b, milestone v1", " --add-assignee @me"],
    ["label", created("x", edit("--add-label", "a", "--add-label", "b")), " after edits were applied: add-assignee", ", assignee @me. Unconfirmed: label a, label b. Not landed: milestone v1", ""],
  ].map(([kind, calls, applied, parts, assign]) => row(`lost ${kind} answer before the milestone write`,
    text("x", ["--label", "a,b", "--milestone", "v1"]),
    { exit: 1, stderr: [SKIP], calls: [...calls, ["edit read-back"]], refusal: {
      error: `PR #1 was created (${URL}), but the write of its labels, assignees and milestone failed: edit failed${applied}: Something went wrong. Read it before a retry.`,
      recovery: `Do not rerun pr create. Landed: the pull request${parts}. ${CHECK_REPAIRS} \`edit-issue.mjs --repo owner/repo --issue 1 --add-label a --add-label b\` (${LABEL_FALLBACK}); \`edit-pr.mjs --repo owner/repo --pr 1${assign} --milestone v1\`.`,
    } }, { gh: { edit: `lost-${kind}` }, dry: printed([], { stdout: ["Would have created a Pull Request with:", "title:\tt", "draft:\ttrue", "base:\tmain", "head:\tfeature", "labels:\ta, b", "assignees:\t@me", "milestones:\tv1", "maintainerCanModify:\ttrue", "body:", "x"] }) })),
  ...[
    ["label", { edit: "fail-label" }, [],
      "the write of its labels, assignees and milestone failed: edit failed after edits were applied: add-assignee: no edit. Not applied: add-label. Read it before a retry.",
      "assignee @me. Not landed: label good first, reviewer u, reviewer @copilot, project Queue",
      "`edit-issue.mjs --repo owner/repo --issue 1 --add-label 'good first'` (" + LABEL_FALLBACK + "); `offer-human-handoff.mjs --repo owner/repo --pr 1 --request-review u`; `request-copilot-review.mjs --repo owner/repo --pr 1` (works only after the PR is marked ready for review); `add-queue-item.mjs --repo owner/repo --project PVT_1 --item 1` (needs a Backlog column; else add the PR in the GitHub UI)"],
    ["lost reviewer", { review: "lost" }, [["review request"]],
      "the write of its reviewers failed: review request failed: GraphQL: Something went wrong while executing your query. Read it before a retry.",
      "assignee @me, label good first. Unconfirmed: reviewer u, reviewer @copilot. Not landed: project Queue",
      "`offer-human-handoff.mjs --repo owner/repo --pr 1 --request-review u`; `request-copilot-review.mjs --repo owner/repo --pr 1` (works only after the PR is marked ready for review); `add-queue-item.mjs --repo owner/repo --project PVT_1 --item 1` (needs a Backlog column; else add the PR in the GitHub UI)"],
    ["reviewer", { review: "fail" }, [["review request"]],
      "the write of its reviewers failed: review request failed: no review",
      "assignee @me, label good first. Not landed: reviewer u, reviewer @copilot, project Queue",
      "`offer-human-handoff.mjs --repo owner/repo --pr 1 --request-review u`; `request-copilot-review.mjs --repo owner/repo --pr 1` (works only after the PR is marked ready for review); `add-queue-item.mjs --repo owner/repo --project PVT_1 --item 1` (needs a Backlog column; else add the PR in the GitHub UI)"],
    ["project", { project: "fail" }, [["review request"], ["board add"]],
      "the write of its project failed: project add failed: no project",
      "assignee @me, label good first, reviewer u, reviewer @copilot. Not landed: project Queue",
      "`add-queue-item.mjs --repo owner/repo --project PVT_1 --item 1` (needs a Backlog column; else add the PR in the GitHub UI)"],
  ].map(([part, gh, more, failure, parts, commands]) => row(`failed ${part} write after the create`,
    text("x", ["--label", "good first", "--reviewer", "u", "--reviewer", "@copilot", "--project", "Queue"]),
    { exit: 1, stderr: [SKIP], calls: flat([created("x", edit("--add-label", "good first")), ...more]), refusal: {
      error: `PR #1 was created (${URL}), but ${failure}`,
      recovery: `Do not rerun pr create. Landed: the pull request, ${parts}. ${CHECK_REPAIRS} ${commands}.`,
    } }, { gh, dry: printed([], { stdout: ["Would have created a Pull Request with:", "title:\tt", "draft:\ttrue", "base:\tmain", "head:\tfeature", "labels:\tgood first", "reviewers:\tu, @copilot", "assignees:\t@me", "projects:\tQueue", "maintainerCanModify:\ttrue", "body:", "x"] }) })),
  row("failed write after the create of a lightweight PR", text("x", ["--lightweight"]), { exit: 1, stderr: [SKIP], calls: created("x"), refusal: {
    error: "PR #1 was created (https://github.com/owner/repo/pull/1), but the write of its labels, assignees and milestone failed: edit failed: no edit",
    recovery: FAILED_ASSIGNMENT + " The board step was skipped: run `add-queue-item.mjs --repo owner/repo --item 1 --column 'In Progress'`.",
  } }, { files: { ".devloops": BOARD }, gh: { edit: "fail" }, dry: dryRun(created("x"), { stderr: [SKIP, "[create-pr] Board note: PR not enqueued (pr-number-not-parsed)."], stdout: [...dryText(created("x")), '{"board":{"enqueued":false,"reason":"pr-number-not-parsed"}}'] }) }),
  row("empty --fill after --fill", ["--fill", "--fill=false", "--body", "x"], refused("--title is required: pass --title <text>, or --fill with --body/--body-file"), { argv: [...BASE.slice(0, -2), "--body", "x", "--fill", "--fill=false"] }),
  row("a milestone that does not exist", text("x", ["--milestone", "m"]), printed([], { exit: 1, stderr: [SKIP, "milestone 'm' not found"], stdout: [] })),
  row("a project that does not exist", text("x", ["--project", "Other"]), printed([], { exit: 1, stderr: [SKIP, "project 'Other' not found"], stdout: [] })),
  { name: "no title", argv: [...BASE.slice(0, -2), ...text("x")], expect: refused("--title is required: pass --title <text>, or --fill with --body/--body-file") },
  { name: "--fill takes the title from the only commit", argv: [...BASE.slice(0, -2), ...text("x"), "--fill"],
    expect: printed([["create", ...BASE.slice(0, -2), "--title", "docs: note", "--body", "x", "--draft"], ASSIGN]),
    dry: printed([], { stdout: dryText(created("x")).map((line) => (line === "title:\tt" ? "title:\tdocs: note" : line)) }) },
];
