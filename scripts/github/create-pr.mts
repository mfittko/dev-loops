#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { resolveBodyOrFile, runChild as _runChild } from "../_cli-primitives.mts";
import { assertConfigLoaded, loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import { gitEnvNoDirOverrides, originHostTest, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { createGitHubClient, listPullRequests } from "@dev-loops/core/github/rest-reads";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { main as addQueueItemMain } from "../projects/add-queue-item.mts";
import { enqueueIssuelessLightweightPr } from "../lib/enqueue-board-item.mts";
import { spawnCreatePr } from "@dev-loops/core/github/pr-writes";
import { detectLinkedIssuePr } from "./detect-linked-issue-pr.mts";
import { evaluateCommentDiscipline } from "../loop/check-comment-discipline.mts";
import { evaluateEarlySurface } from "../loop/early-surface-checks.mts";
import { evaluateAdrTripwire } from "../loop/_adr-tripwire.mts";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { PRE_PR_REVIEW_MISSING, validatePrePrReview } from "../loop/_pre-pr-review-record.mts";
import { renderPrBodyFromIssue } from "../loop/detect-issue-refinement-artifact.mts";
import { createGitClient, main as validateChangelog } from "../lib/changelog-completeness.mts";
import { readFileSync } from "node:fs";
import { viewIssue } from "./view-issue.mts";
import { sandboxFetchRecovery } from "../loop/pre-write-remote-freshness-guard.mts";
import { runCommandCli, type CommandIo, type CommandShell, type Sink } from "../lib/jq-output.mts";
import { asksForHelp, BASE_FETCH_FAILED_BEFORE_PR, HEAD_UNRESOLVABLE, planPrCreate, type Facts, type ListedPr, type Need, type Step } from "./_pr-create-plan.mts";
const USAGE = `Usage: create-pr.mjs [options]
Canonical PR-creation wrapper around \`gh pr create\`. Every PR opened through this
tool is ALWAYS a draft and is self-assigned by default. Never call raw \`gh pr create\`.
Behavior:
  - injects exactly one \`--draft\` when absent (draft is the only mode)
  - defaults \`--base\` (when neither \`--base\`/\`--base=\` nor \`-B\` is given) to
    \`resolveBaseBranch(config)\` so a repo that configures \`workflow.baseBranch\` in
    \`.devloops\` targets that branch instead of \`gh\`'s repository-default fallback;
    an unset \`workflow.baseBranch\` resolves to the auto-detected default branch
    (unchanged targeting). An explicit \`--base\`/\`-B\` always wins and is forwarded
    unchanged. A missing settings file auto-detects; a broken one refuses the
    create, with or without \`--base\`.
  - defaults \`--assignee @me\` when no assignee is given (self-assigned by default)
  - honors an explicit \`--assignee <login>\` / \`-a <login>\` when supplied (no default injected)
  - rejects \`--ready\` before invoking \`gh\`
  - accepts \`--issue <n>\` (consumed here, never forwarded to \`gh\`): declares the
    tracker link this PR closes and makes a missing or mismatched closing
    reference in \`--body\`/\`--body-file\` FATAL (refused before \`gh\` is invoked). A non-final slice PR
    names its issue with a lone \`Refs #<n> [slice: <id>]\` line instead, which satisfies \`--issue <n>\`.
    The closing reference is recognized across GitHub's full closing-keyword
    vocabulary (\`close\`/\`closes\`/\`closed\`, \`fix\`/\`fixes\`/\`fixed\`,
    \`resolve\`/\`resolves\`/\`resolved\`, any case), not only \`Closes\`/\`Fixes\`, and
    EVERY reference in the body is checked. Without \`--issue\`, the expected issue is derived from the
    PR's head branch slug (\`--head\`, else the current branch; \`issue-<N>\` /
    \`dl/issue-<N>-*\`) and a body whose closing
    reference DISAGREES with it is refused (a swapped body cannot silently
    re-point the PR at the wrong issue); a body with no closing reference and an
    issue-less branch both pass (issue-less \`--lightweight\` PRs intentionally
    carry none). \`--allow-cross-issue\` (consumed here, never forwarded to \`gh\`)
    waives that branch-derived mismatch check for a deliberate cross-issue
    reference.
  - refuses opening a PR whose closing keyword/\`--issue\` names an issue that already
    has an open same-repo linked PR (FACADE-LINKED-PR-SINGLE-ARTIFACT), naming the prior
    PR; \`--allow-replacement-pr <prior>\` (consumed here, never forwarded to \`gh\`)
    records a deliberate replacement and lets the create through when <prior> matches the
    detected open linked-PR number. This same-repo linked-PR
    probe follows the base fetch; when it cannot run (no \`--repo\`, or the GitHub
    API unavailable) the guard FAILS CLOSED on ambiguity rather than silently risking a
    duplicate.
  - \`--lightweight\` (consumed here in every form — bare or \`=true/1/false/0\`, last
    occurrence wins — never forwarded to \`gh\`): when an explicit \`--body\`/
    \`--body-file\` also carries no \`Closes #N\`/\`Fixes #N\`, the new PR is issue-less
    lightweight and is auto-enqueued as a board PR item in the configured In Progress column
    (reuses \`tracker.board\` number / title from \`.devloops\`, same as the queue
    scripts). Requires an explicit \`--repo owner/name\` (space or = form, or \`-R\`). A trailing stdout
    line reports the outcome: \`{"board":{"enqueued":bool,...}}\`. No board configured, no
    \`--repo\`, no explicit body source, or an enqueue error is a non-fatal no-op (noted in
    that line; exit code unaffected). Omitting \`--lightweight\`, or a body that already
    carries a closing keyword (tracker-backed), never calls the board.
  - refuses with \`pre_pr_review_missing\` unless a pre-PR review record covers the branch head (PRE-PR-BEFORE-FIRST-PUSH); the writer command is in that rule.
  - refuses with \`head_unresolvable\` (a defensive fallback; the earlier pre-PR record guard normally refuses the same input with \`pre_pr_review_missing\`, which also names \`git fetch origin\`) when \`origin/<base>\` resolves but \`--head\` resolves neither locally nor as \`origin/<branch>\`; run \`git fetch origin\` and retry
  - refuses any \`adr-tripwire:allow\` line in the body, and \`--fill\`/\`--fill-verbose\`/\`--fill-first\` without \`--body\`/\`--body-file\`, and \`--recover\`/\`--editor\`/\`--web\`/\`--template\`/\`-T\` always (gh would source a body this wrapper cannot check, and rejects \`--template\` beside a body); add a decision record instead (the operator writes a waiver in the GitHub UI)
  - refuses an empty, whitespace-only or literal \`null\` \`--body\`/\`--body-file\` (a failed read written back); \`--allow-empty-body\` (boolean: bare or \`=value\`, never a space-separated value; consumed here, never forwarded to \`gh\`) overrides all of these refusals
  - on a tracker-backed PR (a closing reference or a \`Refs #N [slice: <id>]\` line), reads the issue (a tracker-backed create without \`--repo\` is refused; rerun with \`--repo <owner/name>\`) and replaces or inserts the \`## Acceptance criteria\` and \`## Definition of done\` sections and the issue's \`Merge conditions, outside the checklist:\` line in the body from the issue's AC / DoD matrix before the PR-body spec check; a \`Slice\` column limits the rows to the PR's \`[slice: <id>]\` line, and a \`Refs\` slice PR on a matrix with no \`Slice\` column, or any slice PR whose id no \`Slice\` cell names, is refused before any write, and a \`pr-<N>\` slice id renders every row (recovery: add or fix the \`Slice\` cell with \`issue edit\`, or fix the \`[slice: <id>]\` line in the \`--body-file\` and rerun)
  - with \`--issue <n>\`, adds \`--label gate:adversarial\` when that issue carries the label; a failed label read warns and creates the PR without it
  - forwards these \`gh pr create\` options unchanged: \`--title\`/\`-t\`, \`--body\`/\`-b\`, \`--body-file\`/\`-F\` (sent as \`--body\`), \`--base\`/\`-B\`, \`--head\`/\`-H\`, \`--repo\`/\`-R\`, \`--assignee\`/\`-a\`, \`--label\`/\`-l\`, \`--milestone\`/\`-m\`, \`--project\`/\`-p\`, \`--reviewer\`/\`-r\`, \`--draft\`/\`-d\`, \`--fill\`/\`-f\`, \`--fill-verbose\`, \`--fill-first\`, \`--no-maintainer-edit\`, \`--dry-run\`
  - refuses an unknown option or a positional argument with exit code 2 before any GitHub call or write (the message names the supported options); \`--ready\`, \`--recover\`, \`--editor\`, \`--web\` and \`--template\` are refused with exit code 1
  - refuses an option that takes a value and has none with exit code 1 before any read; the value of such an option never counts as a flag
  - preserves the underlying \`gh pr create\` stdout, stderr, and exit code
  - \`--spike-file <findings.md>\` (a spike findings file with Question, Approach and Findings) stamps a no-merge marker in the PR body and keeps the size line advisory; ready-for-review and merge-pr refuse the PR; only this flag binds the marker, and pr create without it and pr edit refuse a body that adds it (ADR 0293)
  - fetches only \`origin <base>\` before the changelog check; refuses with \`base_fetch_failed_before_pr\` on fetch failure (with a \`recovery\` field when the Codex sandbox denies the FETCH_HEAD write of a linked worktree)
  - validates \`--base\` as a non-empty literal branch name before that fetch: refuses empty values, options, refspecs and revision syntax; valid branch names remain supported
  - warns on stderr (\`[create-pr] warning: LIFECYCLE-CHANGELOG-COMPLETENESS\`) and still creates the PR when the changelog check fails against the fetched base and the selected head equals checkout HEAD (CI test:docs stays the fail-closed check); skips for an unresolved origin base or a different head; applies only when \`changelog.required: true\` is set in the committed HEAD \`.devloops\` config file (any loader-order name), otherwise prints a skip notice
  - warns on stderr, and still creates the PR, when the added lines carry a flagged comment (LOCAL-COMMENT-DISCIPLINE) or a tracker-backed body fails the PR-description contract; \`ready-for-review\` and the raw \`gh pr ready\` hook path refuse on both; \`ready-for-review\` and the \`pre-pr-ready-gate\` JSON result name the \`recovery\`
  - after a successful create, prints one JSON line \`{"adrTripwire":...,"sizeBudget":...}\` (ADR-TRIPWIRE-EARLY-SURFACE);
    a block or unknown outcome is advisory and never refuses the already-created PR
  - after a \`Something went wrong\` gh error, lists the open PRs for the head and base once: exactly one found prints its URL and exits 0 (a \`[create-pr] read-back:\` note on stderr); otherwise exits 1 with a \`recovery\` field
Examples:
  dev-loops-run --repo-root <checkout> scripts/github/create-pr.mjs --repo owner/repo --base main --head feature --title "..." --body-file pr.md
  node <dev-loops-package-root>/scripts/github/create-pr.mjs --repo owner/repo --base main --head feature --title "..." --body-file pr.md
Notes:
  - Run \`scripts/github/ready-for-review.mjs\` later to leave draft state; this wrapper never opens a ready PR.
  - Wrapper-owned validation: the supported option set, \`--ready\` (rejected), literal \`--base\` branch names (before fetch), \`--issue\` closing-reference enforcement, the tracker-backed PR-body spec contract (same \`validate-pr-body-spec\` the ready boundary runs — a non-conformant body warns at create and fails closed at the ready flip), and the linked-PR duplicate guard; the values of the forwarded options are validated by \`gh pr create\`.
  - A tracker-backed PR (a closing issue via \`--issue\`/\`Closes #N\`) must carry the spec-of-record sections (Objective, In scope, Acceptance criteria + Definition of done checklists, explicit Non-goals) or create warns and the ready flip refuses; issue-less \`--lightweight\` PRs carry no closing reference and are exempt. Canonical skeleton: \`skills/dev-loop/templates/pr-body.md\`.
  - \`--issue <n>\` makes the closing reference (or a lone \`Refs #<n> [slice: <id>]\` line) a MUST (refused if missing or mismatched); without \`--issue\` the closing keyword is not enforced.
  - The linked-PR duplicate guard runs for any closing keyword/\`--issue\` and fails closed on ambiguity when the probe cannot run.
Exit codes:
  0  \`gh pr create\` succeeded
  1  argument error, wrapper refusal, broken settings file, unreadable body file, git or GitHub read failure, \`gh\` could not be spawned, or an unconfirmed create after a \`Something went wrong\` error
  2  unsupported option or positional argument
  N  same non-zero exit code returned by \`gh pr create\``.trim();
const ISSUE_LABEL_READ_TIMEOUT_MS = 30_000;
// Resolve the current git branch so the closing reference can be checked
// against the issue the branch was cut for when `--issue` is omitted. Injectable
// via runtime for tests; returns null when the branch cannot be resolved.
function resolveCurrentBranch({ cwd = process.cwd(), env = process.env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  try {
    return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      env: gitEnvNoDirOverrides(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}
// True only when `ref` resolves to a commit. Used solely to decide whether the
// comment-discipline preflight has a diffable base at all — the ONLY two cases
// that preflight is allowed to skip are (1) cwd is not a git work tree, and
// (2) the ref itself is absent (rev-parse exits 1). Both are probed
// explicitly below; every other failure (missing git binary, an I/O error, a
// malformed ref that exits non-1, an evaluator bug) is RETHROWN so the caller
// fails closed instead of silently skipping. The git directory overrides are
// stripped from the probe env, mirroring evaluateCommentDiscipline, so an
// inherited override can never point the probe at the wrong repo.
function isResolvableRef(ref: string, { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) {
  const gitEnv = gitEnvNoDirOverrides(env);
  let isWorkTree;
  try {
    isWorkTree = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw err;
    }
    return false; // not a git work tree: documented skip case
  }
  if (isWorkTree !== "true") {
    return false; // not a git work tree: documented skip case
  }
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd,
      env: gitEnv,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch (err) {
    if ((err as { status?: number }).status === 1) {
      return false; // ref genuinely absent: documented skip case
    }
    throw err; // malformed ref, I/O error, missing git: fail closed
  }
}
interface GhSeams {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof _runChild;
}

// Resolve the base branch to inject when the caller gave no explicit
// `--base`/`-B`: `workflow.baseBranch` from `.devloops` at the worktree root
// (normalized to a bare name), else the auto-detected default branch. The repo
// root is resolved via the shared resolveRepoRoot (git-toplevel, with a
// .git/.devloops short-circuit) so config is read from the worktree root even
// when create-pr is invoked from a subdirectory. A broken settings file refuses
// the create before the first write.
export async function resolveBaseDefault(cwd: string, { loadConfig = loadDevLoopConfig }: { loadConfig?: typeof loadDevLoopConfig } = {}) {
  const { config } = assertConfigLoaded(await loadConfig({ repoRoot: resolveRepoRoot(cwd) }));
  return resolveBaseBranch(config, { cwd });
}
interface Seams {
  cwd?: string;
  runChild?: typeof _runChild;
  loadConfig?: typeof loadDevLoopConfig;
  validatePrePrReview?: typeof validatePrePrReview;
  evaluateEarlySurface?: EarlySurface;
}
type CreateRuntime = Seams & GhSeams & { stdout: Sink; stderr: Sink };
type EarlySurface = (input: { baseRefName: string; head: string; prBody: string; repoRoot: string; evaluateAdrTripwireFn: typeof evaluateAdrTripwire; evaluatePrSizeBudgetFn: typeof evaluatePrSizeBudget }) => unknown;
type Request = Extract<Step, { need: Need }>;

// The reads and writes of `pr create`, each under the name of the fact that it gives to the plan.
function factReaders(runtime: CreateRuntime): { [K in Need]: (request: Request) => Facts[K] | Promise<Facts[K]> } {
  const cwd = () => runtime.cwd ?? process.cwd();
  const env = () => runtime.env ?? process.env;
  const gitEnv = () => gitEnvNoDirOverrides(env());
  const oid = (ref: string) => execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: cwd(), env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const gh = () => ({ env: runtime.env, ghCommand: runtime.ghCommand, runChild: runtime.runChild });
  return {
    spikeFindings: ({ file }) => {
      try { return readFileSync(file!, "utf8"); } catch { return ""; /* an unreadable file fails validation in the plan */ }
    },
    configuredBase: () => resolveBaseDefault(cwd(), runtime),
    // An unreadable, empty, whitespace-only or literal `null` --body/--body-file FAILS CLOSED (throws)
    // rather than silently substituting "". --allow-empty-body overrides all but the unreadable file.
    body: async ({ inlineBody = null, inlineBodyFile = null, allowEmptyBody }) => {
      if (inlineBody !== null) return (await resolveBodyOrFile({ body: inlineBody, allowEmptyBody })) ?? null;
      if (inlineBodyFile !== null) return (await resolveBodyOrFile({ bodyFile: inlineBodyFile, allowStdin: false, allowEmptyBody })) ?? null;
      return null; // no --body/--body-file given
    },
    currentBranch: () => resolveCurrentBranch({ cwd: cwd(), env: env() }),
    review: ({ head, base }) => (runtime.validatePrePrReview ?? validatePrePrReview)({ cwd: cwd(), head, base }),
    literalBase: ({ base }) => {
      try {
        const branch = execFileSync("git", ["check-ref-format", "--branch", base!], {
          cwd: cwd(), env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        return branch === base; // a branch expansion is not a literal name
      } catch {
        return false;
      }
    },
    fetch: ({ base }) => {
      try {
        execFileSync("git", ["fetch", "--", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], { cwd: cwd(), env: { ...gitEnv(), LC_ALL: "C", LANGUAGE: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return {};
      } catch (error) {
        const { message, stderr } = error as Error & { stderr?: unknown };
        return { error: { message, recovery: sandboxFetchRecovery(String(stderr)) } };
      }
    },
    baseResolves: ({ base }) => isResolvableRef(`origin/${base}`, { cwd: cwd(), env: gitEnv() }),
    headRef: ({ branch }) => [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].find((ref) => isResolvableRef(ref, { cwd: cwd(), env: gitEnv() })) ?? null,
    comments: ({ base, head }) => evaluateCommentDiscipline({ base: `origin/${base}`, head: head!, repoRoot: cwd(), env: gitEnv() }),
    atHead: ({ head }) => oid(head!) === oid("HEAD"),
    changelog: async ({ base, title }) => {
      const diagnostics: string[] = [];
      const log = { log: (...args: unknown[]) => diagnostics.push(args.join(" ")), error: (...args: unknown[]) => diagnostics.push(args.join(" ")) };
      const childEnv = { ...gitEnv() };
      if (title === null) delete childEnv.DEVLOOPS_PR_TITLE;
      else childEnv.DEVLOOPS_PR_TITLE = title;
      let code;
      try {
        const root = resolveRepoRoot(cwd());
        // `as`: the client calls only this one form of the overloaded execFile.
        const exec = (command: string, args: string[], options: object) => promisify(execFile)(command, args, { ...options, env: childEnv });
        const git = createGitClient(root, exec as Parameters<typeof createGitClient>[1]);
        code = await validateChangelog({ root, base: `origin/${base}`, env: childEnv, log, git, requireHeadInputs: true });
      } catch (error) {
        diagnostics.push((error as Error).message);
        code = 1;
      }
      return { code, diagnostics };
    },
    rendered: async ({ repo, issue, body }) => {
      try {
        return {
          body: await renderPrBodyFromIssue(
            { prBody: body, repo, issue: issue!, recovery: "add or fix the Slice cell with `issue edit`, or fix the `[slice: <id>]` line in the --body-file and rerun `pr create`" },
            gh(),
          ),
        };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
    linked: async ({ repo, issue }) => {
      try {
        return await detectLinkedIssuePr({ repo: repo!, issue: issue! }, gh());
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    labels: async ({ repo, issue }) => {
      try {
        // A null repo makes the read throw, and the plan warns.
        const { issue: view } = await viewIssue({ repo: repo as string, issue: issue!, fields: "labels" }, { env: runtime.env, signal: AbortSignal.timeout(ISSUE_LABEL_READ_TIMEOUT_MS) });
        return { names: view.labels.map((label: { name?: string }) => label.name) };
      } catch (error) {
        return { error: (error as Error).message };
      }
    },
    created: ({ ghArgs, captureStdout }) => spawnCreatePr(ghArgs!, runtime, { captureStdout }),
    listed: async ({ repo, branch }) => {
      try {
        const { owner, name } = parseRepoSlug(repo ?? detectRepoSlug(cwd(), originHostTest(env()))!);
        const prs = await listPullRequests(await createGitHubClient({ env: env(), cwd: cwd() }), {
          owner, repo: name, state: "open", head: branch!, limit: 100,
          fields: ["number", "url", "baseRefName", "headRepositoryOwner", "isCrossRepository"],
        });
        // A full page can be a cut list, so it counts as unreadable.
        return prs.length < 100 ? { prs: prs as unknown as ListedPr[] } : {};
      } catch {
        return {};
      }
    },
    earlySurface: ({ base, head, body }) => {
      const surface: EarlySurface = runtime.evaluateEarlySurface ?? evaluateEarlySurface;
      return surface({ baseRefName: base!, head: head!, prBody: body!, repoRoot: cwd(), evaluateAdrTripwireFn: evaluateAdrTripwire, evaluatePrSizeBudgetFn: evaluatePrSizeBudget });
    },
    board: ({ repo, prNumber }) => enqueueIssuelessLightweightPr({ repo, prNumber: prNumber!, cwd: cwd(), env: env(), runChild: runtime.runChild ?? _runChild, addItem: addQueueItemMain }),
  };
}

// Reads and writes what the plan asks for, in its order, and prints the lines that it gives.
export async function createPr(argv: string[], runtime: CreateRuntime) {
  const facts: Facts = { argv, usage: USAGE };
  const read = factReaders(runtime);
  const printed = { stdout: 0, stderr: 0 };
  for (;;) {
    const step = planPrCreate(facts);
    for (const name of ["stderr", "stdout"] as const) {
      for (const line of step[name].slice(printed[name])) runtime[name].write(`${line}\n`);
      printed[name] = step[name].length;
    }
    if (step.refusal) throw step.refusal;
    if (step.need === undefined) return step.done;
    const fact = await read[step.need](step);
    // The plan asks again for an absent fact, so this would repeat a write.
    if (fact === undefined) throw Object.assign(new Error(`pr create: the step ${step.need} returned nothing`), { recovery: "Read the open pull requests of the head branch before you rerun pr create, and report this defect." });
    // `as`: each reader gives the type of its own fact, which the keyed assignment cannot express.
    (facts as unknown as Record<Need, unknown>)[step.need] = fact;
  }
}
// Preserve typed preflight refusals; formatCliError forwards config_load_failed alone.
function formatRefusal(error: unknown) {
  const envelope = JSON.parse(formatCliError(error));
  const code = (error as { code?: string } | null)?.code ?? "";
  if ([PRE_PR_REVIEW_MISSING, HEAD_UNRESOLVABLE, BASE_FETCH_FAILED_BEFORE_PR].includes(code)) envelope.code = code;
  return JSON.stringify(envelope);
}
const SHELL: CommandShell<{ help: boolean; argv: string[] }, number, Seams> = {
  usage: `${USAGE}\n`,
  // --help/-h wins over every wrapper check, so a valueless --issue beside it is no refusal.
  parse: (argv) => ({ help: asksForHelp(argv), argv }),
  operate: ({ argv }, context) => createPr(argv, context),
  // gh and the command write their own lines, so the runner adds none and keeps the exit code of gh.
  render: () => "",
  exitCode: (code) => code,
  formatError: formatRefusal,
  errorExit: (error) => ((error as { unsupportedOption?: boolean } | null)?.unsupportedOption ? 2 : 1),
};
export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
