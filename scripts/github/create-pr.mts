#!/usr/bin/env node
import { parseArgs } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import {
  detectClosingKeyword,
  extractClosingIssueNumber,
  extractIssueFromBranchSlug,
  extractLoneRefsIssue,
  extractSliceRef,
  resolveClosingRefMismatch,
} from "@dev-loops/core/github/closing-ref-guard";
import { booleanFlagValue, parseIssueNumber, resolveBodyOrFile, runChild as _runChild } from "../_cli-primitives.mts";
import { resolveSettings, applyDevloopsBoard } from "../projects/_resolve-project.mts";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { main as addQueueItemMain } from "../projects/add-queue-item.mts";
import { loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { spawnCreatePr } from "@dev-loops/core/github/pr-writes";
import { detectLinkedIssuePr } from "./detect-linked-issue-pr.mts";
import { evaluateCommentDiscipline } from "../loop/check-comment-discipline.mts";
import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY } from "./ready-for-review.mts";
import { evaluateEarlySurface } from "../loop/early-surface-checks.mts";
import { evaluateAdrTripwire } from "../loop/_adr-tripwire.mts";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { PRE_PR_REVIEW_MISSING, validatePrePrReview } from "../loop/_pre-pr-review-record.mts";
import { waiverLineChangeRefusal } from "../loop/adr-waiver-markers.mts";
import { validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/issue-refinement-artifact";
import { renderPrBodyFromIssue } from "../loop/detect-issue-refinement-artifact.mts";
import { createGitClient, main as validateChangelog } from "../lib/changelog-completeness.mts";
import { readFileSync } from "node:fs";
import { validateSpikeExplorationSections } from "../refine/_spike-file-validator.mts";
import { SPIKE_PR_MARKER, hasSpikePrMarker } from "./_spike-pr-marker.mts";
import { viewIssue } from "./view-issue.mts";
import { SECOND_MODEL_LABEL } from "./_second-model-review.mts";
import { sandboxFetchRecovery } from "../loop/pre-write-remote-freshness-guard.mts";
import { runCommandCli, type CommandIo, type CommandShell, type Sink } from "../lib/jq-output.mts";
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
    unchanged. Resolution never throws (a missing/malformed config auto-detects).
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
  node scripts/github/create-pr.mjs --repo owner/repo --base main --head feature --title "..." --body-file pr.md
  node <dev-loops-package-root>/scripts/github/create-pr.mjs --repo owner/repo --base main --head feature --title "..." --body-file pr.md
Notes:
  - Run \`scripts/github/ready-for-review.mjs\` later to leave draft state; this wrapper never opens a ready PR.
  - Wrapper-owned validation: the supported option set, \`--ready\` (rejected), literal \`--base\` branch names (before fetch), \`--issue\` closing-reference enforcement, the tracker-backed PR-body spec contract (same \`validate-pr-body-spec\` the ready boundary runs — a non-conformant body warns at create and fails closed at the ready flip), and the linked-PR duplicate guard; the values of the forwarded options are validated by \`gh pr create\`.
  - A tracker-backed PR (a closing issue via \`--issue\`/\`Closes #N\`) must carry the spec-of-record sections (Objective, In scope, Acceptance criteria + Definition of done checklists, explicit Non-goals) or create warns and the ready flip refuses; issue-less \`--lightweight\` PRs carry no closing reference and are exempt. Canonical skeleton: \`skills/dev-loop/templates/pr-body.md\`.
  - \`--issue <n>\` makes the closing reference (or a lone \`Refs #<n> [slice: <id>]\` line) a MUST (refused if missing or mismatched); without \`--issue\` the closing keyword is not enforced.
  - The linked-PR duplicate guard runs for any closing keyword/\`--issue\` and fails closed on ambiguity when the probe cannot run.
Exit codes:
  0  \`gh pr create\` succeeded
  1  argument error, wrapper refusal, unreadable body file, git or GitHub read failure, \`gh\` could not be spawned, or an unconfirmed create after a \`Something went wrong\` error
  2  unsupported option or positional argument
  N  same non-zero exit code returned by \`gh pr create\``.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);
const BASE_FETCH_FAILED_BEFORE_PR = "base_fetch_failed_before_pr";
const ISSUE_LABEL_READ_TIMEOUT_MS = 30_000;
const READY_FLAG_PATTERN = /^--ready(?:$|=)/u;
// Bare and inline-boolean forms, mirroring DRAFT_FLAG_PATTERN below: every
// matching token is consumed (never forwarded to gh, which rejects unknown
// flags), and the LAST occurrence decides — bare or =true/=1 enables,
// anything else (=false, =0, ...) disables.
const LIGHTWEIGHT_FLAG_PATTERN = /^--lightweight(?:=(.*))?$/iu;
// `--issue <n>` declares the tracker link this PR closes. Consumed by the
// wrapper (never forwarded to gh), same shape as --repo.
const ISSUE_FLAG_PATTERN = /^--issue(?:=(.*))?$/u;
// `--spike-file <findings.md>` opens a spike PR: stamps the no-merge marker (ADR 0293). Consumed by the wrapper.
const SPIKE_FILE_FLAG_PATTERN = /^--spike-file(?:=(.*))?$/u;
// `--allow-replacement-pr <prior>` records a deliberate replacement of
// an existing open linked PR, overriding the duplicate-refusal guard. Consumed
// by the wrapper (never forwarded to gh).
const ALLOW_REPLACEMENT_FLAG_PATTERN = /^--allow-replacement-pr(?:=(.*))?$/u;
// `--allow-cross-issue` records a deliberate cross-issue closing reference,
// waiving the branch-derived closing-reference mismatch guard. Consumed by the
// wrapper (never forwarded to gh).
// `--allow-empty-body` (boolean) lets an empty, whitespace-only or literal `null` body through the shared guard.
const ALLOW_EMPTY_BODY_FLAG_PATTERN = /^--allow-empty-body(?:=(.*))?$/iu;
const ALLOW_CROSS_ISSUE_FLAG_PATTERN = /^--allow-cross-issue(?:=(.*))?$/iu;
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
const HEAD_UNRESOLVABLE = "head_unresolvable";
const PR_URL_NUMBER_PATTERN = /\/pull\/(\d+)(?:\D|$)/u;
const DRAFT_FLAG_PATTERN = /^--draft(?:=(.*))?$/iu;
// Detect both the long `--assignee`/`--assignee=<login>` forms and the `-a`
// short flag that `gh pr create` documents, so an explicit assignee in either
// form suppresses the `--assignee @me` default (otherwise a caller passing
// `-a <login>` would get a conflicting `--assignee @me` injected).
const ASSIGNEE_FLAG_PATTERN = /^(?:--assignee(?:$|=)|-a$)/u;
const DEFAULT_ASSIGNEE = "@me";
// Closing-reference primitives are owned by the shared core guard so create-pr
// and edit-pr compare `Closes #N` / `Fixes #N` against the branch's resolved
// issue with one implementation.
// Resolves the body value in BOTH the space form (`--body <text>` /
// `--body-file <path>`) AND the inline form (`--body=<text>` /
// `--body-file=<path>`) via the same both-forms getFlagValue the other flags
// use. The inline `=` form MUST NOT bypass the wrapper's body-derived guards
// (closing-reference enforcement, comment-discipline preflight, tracker-backed
// PR-body spec): gh honors `--body=<text>`, so a guard that only saw the space
// form could be sidestepped by writing `--body=`. Never reads stdin (`gh pr
// create` doesn't either — body always comes from an explicit --body/--body-file).
// An unreadable, empty, whitespace-only or literal `null` --body/--body-file FAILS
// CLOSED (throws) rather than silently substituting "" (which used to let a
// broken/blank --body-file open a body-less PR unnoticed). `--allow-empty-body`
// overrides the empty, whitespace-only and `null` refusals.
async function resolveBody(args: string[], allowEmptyBody = false): Promise<string | null> {
  const { body, bodyFile } = scanPrFlags(args);
  if (body !== null) {
    return (await resolveBodyOrFile({ body, allowEmptyBody })) ?? null;
  }
  if (bodyFile !== null) {
    return (await resolveBodyOrFile({ bodyFile, allowStdin: false, allowEmptyBody })) ?? null;
  }
  return null; // no --body/--body-file given
}
// pflag-style scan of forwarded `gh pr create` flags, including effective
// repo/head/base/title/body values (last occurrence wins; space, `=`, attached
// and bundled short forms), only in flag position, so a flag VALUE that merely starts
// with `-b`/`-F` (for example `--title -bump`) is never read as the body.
// `sourced` is true when gh sources the body itself (--fill*, --template, --editor, --web, -f, -T, -e, -w),
// so its marker lines cannot be checked here.
const SCAN_OPTIONS: Record<string, { type: "string" | "boolean"; short?: string }> = {
  assignee: { type: "string", short: "a" }, base: { type: "string", short: "B" }, body: { type: "string", short: "b" },
  "body-file": { type: "string", short: "F" }, head: { type: "string", short: "H" }, label: { type: "string", short: "l" },
  milestone: { type: "string", short: "m" }, project: { type: "string", short: "p" }, recover: { type: "string" },
  reviewer: { type: "string", short: "r" }, repo: { type: "string", short: "R" }, template: { type: "string", short: "T" },
  title: { type: "string", short: "t" },
  fill: { type: "boolean", short: "f" },
  "fill-verbose": { type: "boolean" },
  "fill-first": { type: "boolean" },
  editor: { type: "boolean", short: "e" },
  web: { type: "boolean", short: "w" },
};
interface PrFlags {
  body: string | null;
  bodyFile: string | null;
  title: string | null;
  head: string | null;
  base: string | null;
  repo: string | null;
  sourced: boolean;
  alwaysRefused: boolean;
}
function scanPrFlags(args: string[]) {
  const found: PrFlags = { body: null, bodyFile: null, title: null, head: null, base: null, repo: null, sourced: false, alwaysRefused: false };
  const { tokens } = parseArgs({ args, options: SCAN_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  // `!`: `tokens: true` returns them.
  for (const token of tokens!) {
    if (token.kind !== "option") continue;
    if (["fill", "fill-verbose", "fill-first", "template", "recover", "editor", "web"].includes(token.name)) found.sourced = true;
    if (token.name === "editor" || token.name === "web" || token.name === "template") found.alwaysRefused = true;
    let value = typeof token.value === "string" ? token.value : null;
    // pflag strips one leading "=" from an inline short value (`-b=x`); parseArgs keeps it.
    if (value !== null && token.inlineValue && /^-[^-]/u.test(token.rawName) && value.startsWith("=")) value = value.slice(1);
    if (token.name === "body") found.body = value;
    else if (token.name === "body-file") found.bodyFile = value;
    else if (token.name === "title") found.title = value;
    else if (token.name === "head") found.head = value;
    else if (token.name === "base") found.base = value;
    else if (token.name === "repo") found.repo = value;
  }
  return found;
}
// The option table of the command: the `gh pr create` flags, the wrapper's own, and those refused with their own reason.
const OPTIONS: typeof SCAN_OPTIONS = {
  ...SCAN_OPTIONS,
  draft: { type: "boolean", short: "d" }, "no-maintainer-edit": { type: "boolean" }, "dry-run": { type: "boolean" },
  issue: { type: "string" }, "spike-file": { type: "string" }, "allow-replacement-pr": { type: "string" },
  lightweight: { type: "boolean" }, "allow-cross-issue": { type: "boolean" }, "allow-empty-body": { type: "boolean" },
  ready: { type: "boolean" }, help: { type: "boolean", short: "h" },
};
const REFUSED_BY_OWN_RULE = ["ready", "recover", "editor", "web", "template"];
// An option outside the table is refused here, before any GitHub call or write.
function assertSupportedOptions(argv: readonly string[]) {
  const { tokens } = parseArgs({ args: [...argv], options: OPTIONS, strict: false, allowPositionals: true, tokens: true });
  for (const token of tokens!) {
    // A bare --help/-h never gets here, so a help token here is a form the command does not read.
    if (token.kind === "option" && token.name !== "help" && Object.hasOwn(OPTIONS, token.name)) continue;
    const given = token.kind === "option" ? (token.rawName === "--help" ? argv[token.index] : token.rawName) : token.kind === "positional" ? token.value : "--";
    const supported = Object.keys(OPTIONS).filter((name) => !REFUSED_BY_OWN_RULE.includes(name)).map((name) => `--${name}`).join(", ");
    throw Object.assign(parseError(`Unknown argument: ${given} (supported options: ${supported})`), {
      recovery: `Rerun without ${given} and any value given with it; run the script with --help to list the accepted flags.`,
      unsupportedOption: true,
    });
  }
}
// Rewrites every `--body-file`/`-F` occurrence (space, `=`, attached and
// bundled short forms) into one inline `--body <text>`, so gh writes exactly
// the bytes the waiver guard checked instead of re-reading the path.
function inlineBodyFile(args: string[], text: string) {
  const { tokens } = parseArgs({ args, options: SCAN_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  const next: Array<string | null> = [...args];
  for (const token of tokens!) {
    if (token.kind !== "option" || token.name !== "body-file") continue;
    const arg = args[token.index];
    if (arg.startsWith("--")) next[token.index] = null;
    else {
      const rest = arg.slice(0, arg.indexOf("F"));
      next[token.index] = rest === "-" ? null : rest;
    }
    if (!token.inlineValue) next[token.index + 1] = null;
  }
  return [...next.filter((arg): arg is string => arg !== null), "--body", text];
}
// A plain string value for a single-value flag, in both the space form
// (`--repo owner/name`) and the inline form (`--repo=owner/name`); unlike
// resolveBody, never reads a file. Returns null when the flag is absent.
function getFlagValue(args: string[], flagPattern: RegExp) {
  const idx = args.findIndex((token) => flagPattern.test(token));
  if (idx === -1) return null;
  const eq = args[idx].indexOf("=");
  if (eq !== -1) return args[idx].slice(eq + 1);
  return idx + 1 < args.length ? args[idx + 1] : null;
}
function parsePrNumberFromOutput(stdout: string) {
  const match = PR_URL_NUMBER_PATTERN.exec(stdout ?? "");
  return match ? Number(match[1]) : null;
}
// Generic, idempotent, fail-open board add shared by create-pr (lightweight
// PRs -> In Progress) and create-issue (new issues -> Backlog): the one guard
// all callers route through (QUEUE-BOARD-LINKED). Reuses .devloops
// tracker.board resolution and add-queue-item's idempotent add rather than
// reimplementing the board API. An ADD only — status transitions stay
// orchestrator-owned per sanctioned-commands.mjs. Never throws: an
// unconfigured board, missing --repo, unparsed item number, or enqueue
// failure are all non-fatal no-ops reported in the returned shape.
type AddArgs = Parameters<typeof addQueueItemMain>[0];
interface BoardTarget {
  repo?: string | null;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  runChild?: typeof _runChild;
}
export type BoardResult =
  | { enqueued: false; reason: string }
  | { enqueued: true; reason?: undefined; itemId: string; issueNumber?: number | null; prNumber?: number | null; status?: string; alreadyPresent?: boolean; placement?: { ok: boolean; reason?: string } };
export async function enqueueBoardItem({ repo, itemNumber, column, cwd, env, runChild, signal }: BoardTarget & { itemNumber: number | null; column?: AddArgs["column"]; signal?: AbortSignal }): Promise<BoardResult> {
  if (!repo) return { enqueued: false, reason: "repo-not-specified" };
  if (itemNumber === null || !Number.isInteger(itemNumber) || itemNumber < 1) return { enqueued: false, reason: "item-number-not-parsed" };
  const settings = resolveSettings(cwd);
  if (!settings?.project && !settings?.title) {
    return { enqueued: false, reason: "no-board-configured" };
  }
  const { error: columnError } = loadStateColumnMap(cwd);
  if (columnError) {
    return { enqueued: false, reason: `config-error: ${columnError}` };
  }
  const args: AddArgs = { repo, item: itemNumber };
  applyDevloopsBoard(args, cwd);
  args.column = column ?? { logical: LOGICAL_COLUMN.IN_PROGRESS };
  try {
    const result: Awaited<ReturnType<typeof addQueueItemMain>> & { placement?: { ok: boolean; reason?: string } } = await addQueueItemMain(args, { env, runChild, cwd, signal });
    const { itemId, issueNumber, prNumber, status, alreadyPresent } = result.item;
    return { enqueued: true, itemId, issueNumber, prNumber, status, alreadyPresent, ...(result.placement ? { placement: result.placement } : {}) };
  } catch (err) {
    return { enqueued: false, reason: `enqueue-error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// Back-compat alias: issue-less lightweight PRs enqueue into In Progress. Keeps
// the historical return contract (prNumber + no issueNumber) so existing
// consumers of the lightweight-PR board note stay unchanged.
export async function enqueueIssuelessLightweightPr({ repo, prNumber, cwd, env, runChild }: BoardTarget & { prNumber: number | null }) {
  if (prNumber === null || !Number.isInteger(prNumber) || prNumber < 1) return { enqueued: false, reason: "pr-number-not-parsed" };
  const board = await enqueueBoardItem({ repo, itemNumber: prNumber, cwd, env, runChild });
  if (!board.enqueued && board.reason === "item-number-not-parsed") board.reason = "pr-number-not-parsed";
  if (board.enqueued) {
    const { itemId, prNumber: n, status, alreadyPresent } = board;
    return { enqueued: true, itemId, prNumber: n, status, alreadyPresent };
  }
  return board;
}
// FACADE-LINKED-PR-SINGLE-ARTIFACT: refuse opening a PR whose closing
// keyword/`--issue` names an issue with an already-open same-repo linked PR
// (no issue may accrue a second, shadowing PR). `--allow-replacement-pr
// <prior>` records a deliberate replacement (must match the detected open
// linked-PR number). Issue-less lightweight PRs carry no closing keyword and
// are exempt. FAILS CLOSED on ambiguity (missing `--repo` or GitHub API
// unavailable) rather than silently risking a duplicate.
//
// Return value: `{ refusal: string | null, replaced?: number }` — `refusal`
// non-null refuses with that reason (null = allow); `replaced` records the
// prior PR number when a replacement override was honored.
interface GhSeams {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: typeof _runChild;
}
export async function resolveLinkedPrGuard({ repo, issue, allowReplacementPr, body = null, runtime = {} }: { repo: string | null; issue: number; allowReplacementPr: number | null; body?: string | null; runtime?: GhSeams }): Promise<{ refusal: string | null; replaced?: number }> {
  // A slice PR names its issue on a slice line, so sibling slice PRs are expected.
  // A requested replacement is never swallowed by the skip.
  const slice = extractSliceRef(body);
  if (allowReplacementPr === null && slice?.issue === issue) return { refusal: null };
  // Treat an absent OR empty/whitespace repo slug as missing — an empty
  // `--repo=`/`--repo ""` would otherwise reach the network probe and be
  // misreported as "API unavailable" instead of the honest fail-closed
  // ambiguity refusal.
  if (repo === null || (typeof repo === "string" && repo.trim() === "")) {
    return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: cannot verify whether issue #${issue} already has an open linked PR because --repo owner/name was not provided — refusing on ambiguity (fail closed). Pass --repo owner/name to enable the same-repo duplicate-linked-PR check.` };
  }
  let linked;
  try {
    linked = await detectLinkedIssuePr({ repo, issue }, { env: runtime.env, ghCommand: runtime.ghCommand, runChild: runtime.runChild });
  } catch (err) {
    return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: could not verify whether issue #${issue} already has an open linked PR because the GitHub API was unavailable (${err instanceof Error ? err.message : String(err)}) — refusing on ambiguity (fail closed).` };
  }
  if (!linked.hasOpenLinkedPr) {
    return { refusal: null };
  }
  if (allowReplacementPr !== null && Number(allowReplacementPr) === Number(linked.prNumber)) {
    return { refusal: null, replaced: allowReplacementPr };
  }
  return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: issue #${issue} already has an open linked PR #${linked.prNumber} (${linked.prUrl}) — refusing to open a duplicate. Pass --allow-replacement-pr ${linked.prNumber} to record a deliberate replacement.` };
}

export function buildCreatePrArgs(argv: readonly string[], { baseDefault = null }: { baseDefault?: string | null } = {}) {
  const args = [...argv];
  if (args.includes("--help") || args.includes("-h")) {
    return {
      help: true,
      ghArgs: null,
    };
  }
  if (args.some((token) => READY_FLAG_PATTERN.test(token))) {
    throw parseError("create-pr rejects --ready; open the PR as draft first, then run `scripts/github/ready-for-review.mjs` after the draft gate is satisfied");
  }
  const draftTokens = args.filter((token) => DRAFT_FLAG_PATTERN.test(token));
  const lastDraftToken = draftTokens.at(-1) ?? null;
  const lastDraftSuppliesDraft = lastDraftToken !== null && booleanFlagValue(lastDraftToken === "--draft" ? undefined : lastDraftToken.slice("--draft=".length));
  const hasAssignee = args.some((token) => ASSIGNEE_FLAG_PATTERN.test(token));
  // Inject the resolved base default only when the caller gave no explicit
  // `--base`/`-B` — an explicit base always wins and is forwarded unchanged, so
  // exactly one `--base` ever reaches gh. A null/empty baseDefault injects
  // nothing (main only resolves one when base is absent; a caller passing base
  // resolves none).
  const base = scanPrFlags(args).base;
  if (base !== null && base.trim().length === 0) {
    throw parseError("--base requires a non-empty literal branch name (omit the flag to use the default)");
  }
  const hasBase = base !== null;
  const injectBase = !hasBase && typeof baseDefault === "string" && baseDefault.trim().length > 0;
  return {
    help: false,
    ghArgs: [
      "pr",
      "create",
      ...args,
      ...(injectBase ? ["--base", baseDefault] : []),
      ...(hasAssignee ? [] : ["--assignee", DEFAULT_ASSIGNEE]),
      ...(lastDraftSuppliesDraft ? [] : ["--draft"]),
    ],
  };
}

// Resolve the base branch to inject when the caller gave no explicit
// `--base`/`-B`: `workflow.baseBranch` from `.devloops` at the worktree root
// (normalized to a bare name), else the auto-detected default branch. The repo
// root is resolved via the shared resolveRepoRoot (git-toplevel, with a
// .git/.devloops short-circuit) so config is read from the worktree root even
// when create-pr is invoked from a subdirectory. Never throws — a missing or
// malformed config degrades to auto-detect via resolveBaseBranch.
export async function resolveBaseDefault(cwd: string, { loadConfig = loadDevLoopConfig }: { loadConfig?: typeof loadDevLoopConfig } = {}) {
  let config = null;
  try {
    ({ config } = await loadConfig({ repoRoot: resolveRepoRoot(cwd) }));
  } catch {
    config = null;
  }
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
/** The fields of the open PR list that the read-back asks for. */
interface ListedPr {
  number?: number;
  url?: string;
  baseRefName?: string;
  headRepositoryOwner?: { login?: string };
  isCrossRepository?: boolean;
}
export async function createPr(argv: string[], runtime: CreateRuntime) {
  // Last occurrence wins, same as the --draft handling in buildCreatePrArgs.
  // Each boolean flag: bare enables, `=false`/`=0` disables, last occurrence wins. --allow-cross-issue and
  // --allow-empty-body refuse a space-form value, which would BOTH leak the stray token to `gh` AND (bare
  // token present) wrongly enable the flag, a fail-open on the guard's own escape hatch.
  const booleanFlags: Record<string, boolean> = {};
  const wrapperSwitches: Array<[string, RegExp, boolean]> = [
    ["lightweight", LIGHTWEIGHT_FLAG_PATTERN, false],
    ["allow-cross-issue", ALLOW_CROSS_ISSUE_FLAG_PATTERN, true],
    ["allow-empty-body", ALLOW_EMPTY_BODY_FLAG_PATTERN, true],
  ];
  for (const [name, pattern, refuseSpaceValue] of wrapperSwitches) {
    const flag = `--${name}`;
    const bareIdx = refuseSpaceValue ? argv.findIndex((token) => token === flag) : -1;
    const next = bareIdx === -1 ? undefined : argv[bareIdx + 1];
    if (typeof next === "string" && !next.startsWith("-")) {
      throw parseError(`${flag} is a boolean flag: pass it bare (${flag}) or as ${flag}=false, never a space-separated value`);
    }
    const last = argv.filter((token) => pattern.test(token)).at(-1) ?? null;
    booleanFlags[name] = last !== null && booleanFlagValue(last === flag ? undefined : last.slice(flag.length + 1));
  }
  const { lightweight, "allow-cross-issue": allowCrossIssue, "allow-empty-body": allowEmptyBody } = booleanFlags;
  // --issue <n> declares the tracker link this PR closes. Consumed by
  // the wrapper (never forwarded to gh) and makes the closing reference
  // (`Closes #n` / `Fixes #n`) a MUST — missing or mismatched is refused.
  const issuePresent = argv.some((token) => ISSUE_FLAG_PATTERN.test(token));
  const issueRaw = getFlagValue(argv, ISSUE_FLAG_PATTERN);
  let issue = null;
  if (issuePresent) {
    // A present-but-valueless --issue (bare trailing token, or `--issue=`)
    // MUST refuse rather than silently skip enforcement — silently dropping
    // the MUST on a malformed invocation is the exact gap this PR closes.
    // Route through the shared parseIssueNumber primitive so the
    // positive-integer rule lives in one place (@dev-loops/core/cli/primitives).
    issue = parseIssueNumber(issueRaw ?? "", parseError);
  }
  // --allow-replacement-pr <prior> records a deliberate replacement of
  // an existing open linked PR (must match the detected prior PR number).
  // A present-but-valueless flag (bare trailing token, or `--allow-replacement-pr=`)
  // MUST refuse rather than silently skip the override — mirroring the
  // --issue MUST (copilot review finding).
  const allowReplacementPresent = argv.some((token) => ALLOW_REPLACEMENT_FLAG_PATTERN.test(token));
  const allowReplacementRaw = getFlagValue(argv, ALLOW_REPLACEMENT_FLAG_PATTERN);
  if (allowReplacementPresent && (allowReplacementRaw === null || allowReplacementRaw.trim() === "")) {
    throw parseError("--allow-replacement-pr requires a positive integer PR number (the existing open linked PR being replaced)");
  }
  let allowReplacementPr = null;
  if (allowReplacementRaw !== null) {
    const trimmed = allowReplacementRaw.trim();
    if (!/^[1-9]\d*$/u.test(trimmed)) {
      throw parseError("--allow-replacement-pr must be a positive integer PR number (the existing open linked PR being replaced)");
    }
    allowReplacementPr = Number(trimmed);
  }
  const spikeFile = getFlagValue(argv, SPIKE_FILE_FLAG_PATTERN);
  if (argv.some((token) => SPIKE_FILE_FLAG_PATTERN.test(token))) {
    let findings = "";
    try { findings = readFileSync(spikeFile ?? "", "utf8"); } catch { /* an unreadable file fails validation below */ }
    if (!validateSpikeExplorationSections(findings).ok) {
      throw parseError("--spike-file requires a readable spike findings file with non-empty Question, Approach and Findings sections");
    }
  }
  assertSupportedOptions(argv);
  // Strip --lightweight, --issue, --allow-replacement-pr, and
  // --allow-cross-issue (each with its value in the space form) so none is
  // forwarded to `gh pr create` (which rejects unknown flags).
  // for...of + skip-flag avoids a hand-rolled index loop (arg-parsing contract).
  const forwardedArgv = [];
  let skipNext = false;
  for (const token of argv) {
    if (skipNext) { skipNext = false; continue; }
    if (LIGHTWEIGHT_FLAG_PATTERN.test(token)) continue;
    if (ISSUE_FLAG_PATTERN.test(token)) {
      // = form carries the value; space form consumes the next token too.
      if (!token.includes("=")) skipNext = true;
      continue;
    }
    if (SPIKE_FILE_FLAG_PATTERN.test(token)) {
      if (!token.includes("=")) skipNext = true;
      continue;
    }
    if (ALLOW_REPLACEMENT_FLAG_PATTERN.test(token)) {
      // = form carries the value; space form consumes the next token too.
      if (!token.includes("=")) skipNext = true;
      continue;
    }
    // Boolean flag (bare or `=value`): never consumes a following space token.
    if (ALLOW_CROSS_ISSUE_FLAG_PATTERN.test(token)) continue;
    if (ALLOW_EMPTY_BODY_FLAG_PATTERN.test(token)) continue;
    forwardedArgv.push(token);
  }
  // When the caller gave no explicit --base/-B, resolve the default base from
  // workflow.baseBranch (or the auto-detected default branch) so a configured
  // non-default base is honored instead of gh's repository-default fallback.
  const sources = scanPrFlags(forwardedArgv);
  const hasBase = sources.base !== null;
  const baseDefault = hasBase
    ? null
    : await resolveBaseDefault(runtime.cwd ?? process.cwd(), runtime);
  // `!`: the arguments are null only for --help, which never reaches createPr.
  let ghArgs: string[] = buildCreatePrArgs(forwardedArgv, { baseDefault }).ghArgs!;
  if (sources.body !== null && sources.bodyFile !== null) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  let body = await resolveBody(forwardedArgv, allowEmptyBody);
  if (forwardedArgv.some((token) => token === "--recover" || token.startsWith("--recover="))) {
    throw parseError("ADR-TRIPWIRE-STANDING-WAIVER: --recover loads a saved body that this wrapper cannot check, even with --body or --body-file; remove --recover");
  }
  if (sources.alwaysRefused || (body === null && sources.sourced)) {
    throw parseError("ADR-TRIPWIRE-STANDING-WAIVER: --fill/--fill-verbose/--fill-first/--template/--recover/--editor/--web source the body outside this wrapper, so a waiver line cannot be ruled out; remove the flag and pass --body or --body-file instead");
  }
  if (sources.bodyFile !== null) {
    // `!`: a --body-file resolves to text or refuses.
    ghArgs = buildCreatePrArgs(inlineBodyFile(forwardedArgv, body!), { baseDefault }).ghArgs!;
  }
  // No body source: pass an explicit empty body so gh never prompts for one.
  if (body === null) ghArgs = [...ghArgs, "--body", ""];
  // The marker belongs to --spike-file PRs only: a body that carries it otherwise could never be readied or merged.
  if (spikeFile === null && hasSpikePrMarker(body)) {
    throw parseError("the body carries the spike no-merge marker line; it is stamped only by --spike-file (ADR 0293)");
  }
  // The last --body wins, so the marker survives every body source.
  if (spikeFile !== null && !hasSpikePrMarker(body)) {
    const stamped = `${body ?? ""}\n\n${SPIKE_PR_MARKER}\n`;
    ghArgs = [...ghArgs, "--body", stamped];
  }
  // ADR-TRIPWIRE-STANDING-WAIVER: a new PR starts with no waiver line.
  const waiverRefusal = waiverLineChangeRefusal({ currentBody: "", nextBody: body ?? "", action: "create" });
  if (waiverRefusal) {
    throw parseError(waiverRefusal);
  }
  // With --issue <n> the issue link is a MUST (a closing keyword or a lone
  // `Refs #<n> [slice: <id>]` slice line). A warning is
  // invisible under --jq (which the repo's token-discipline contract
  // mandates), so a missing or mismatched reference is refused before gh is
  // invoked. Without --issue the caller has not declared a tracker link, so
  // there is nothing to enforce (issue-less lightweight PRs intentionally
  // carry no closing keyword).
  if (issue !== null) {
    const closingNumber = extractClosingIssueNumber(body) ?? extractLoneRefsIssue(body ?? "");
    if (closingNumber === null) {
      throw parseError(`--issue ${issue} requires a closing reference (Closes #${issue}, Fixes #${issue} or Refs #${issue} [slice: <id>]) in --body/--body-file, but none was found — a closing keyword is what makes GitHub auto-close the linked issue on merge`);
    }
    if (closingNumber !== issue) {
      throw parseError(`--issue ${issue} requires the closing reference to match, but the body closes or refs #${closingNumber} — refusing a mismatched closing reference`);
    }
    // The first reference matches, but GitHub closes EVERY reference — refuse a
    // later disagreeing one too so a swapped body can't smuggle a second wrong
    // close past a correct first one. --allow-cross-issue does NOT apply here: it
    // waives only the branch-derived guard (when --issue is omitted); an explicit
    // --issue is the operator's declaration, so every reference must match it.
    const extraRefusal = resolveClosingRefMismatch({ body, expectedIssue: issue, allowCrossIssue: false });
    if (extraRefusal) {
      throw parseError(extraRefusal);
    }
  } else {
    // No explicit --issue: derive the expected issue from the PR's head branch
    // slug — the explicit `--head` value, else (like gh) the current branch. A
    // body whose closing reference disagrees with that issue is refused
    // (fail-closed) so a swapped body cannot silently re-point the PR at the
    // wrong issue. A branch with no issue (issue-less), a body with no closing
    // reference, and --allow-cross-issue all pass.
    const headBranch = sources.head
      || resolveCurrentBranch({ cwd: runtime.cwd ?? process.cwd(), env: runtime.env ?? process.env });
    const refusal = resolveClosingRefMismatch({
      body,
      expectedIssue: extractIssueFromBranchSlug(headBranch),
      allowCrossIssue,
    });
    if (refusal) {
      throw parseError(refusal);
    }
  }
  // PRE-PR-BEFORE-FIRST-PUSH guard: every create (lightweight included) needs a pre-PR review record for the
  // branch head named by --head (an `owner:` prefix is stripped), else the current HEAD. The head is the
  // local ref, or origin/<head> when only that exists; a local/remote divergence is refused. Plan-doc
  // promotion (a diff of only docs/phases/**/*.md) is exempt; skills/** prose needs a record.
  {
    const headFlag = sources.head;
    const headRef = headFlag ? headFlag.trim().replace(/^[^:]*:/u, "") : undefined;
    const baseRef = hasBase ? sources.base : baseDefault;
    const review: { ok: boolean; code?: string; detail?: string } = await (runtime.validatePrePrReview ?? validatePrePrReview)({
      cwd: runtime.cwd ?? process.cwd(),
      head: headRef || undefined,
      base: typeof baseRef === "string" && baseRef.trim() ? baseRef.trim().replace(/^origin\//u, "") : undefined,
    });
    if (!review.ok) {
      throw Object.assign(parseError(`${review.code}: ${review.detail}`), { code: review.code });
    }
  }
  // LOCAL-COMMENT-DISCIPLINE preflight: warn before gh is invoked when the
  // diff about to become the PR adds a runtime comment the shared evaluator
  // (also used by the ready boundary) would block. Base is normalized to
  // `origin/<bare>` to match the ready boundary's diff base exactly. The ONLY
  // case that skips this preflight and defers to that boundary, where the ready
  // flip refuses, is an unresolvable base (non-git dir, no such remote
  // ref) — checked narrowly via isResolvableRef() BEFORE the evaluator runs.
  // Once the base resolves, evaluateCommentDiscipline runs uncaught: a git I/O
  // error, a malformed-ref rejection, or an evaluator bug propagates and
  // refuses PR creation, matching how the ready boundary lets it throw.
  let resolvedHead = "HEAD";
  // Create-time findings the ready flip re-checks (or CI owns) report as warnings, not refusals (ADR 4129).
  const warnings = [];
  const skipNotices = [];
  const baseForDiff = hasBase ? sources.base : baseDefault;
  if (typeof baseForDiff === "string" && baseForDiff.trim().length > 0) {
    const bareBase = baseForDiff.trim().replace(/^origin\//u, "");
    const diffCwd = runtime.cwd ?? process.cwd();
    const diffEnv = gitEnvNoDirOverrides(runtime.env ?? process.env);
    try {
      const branch = execFileSync("git", ["check-ref-format", "--branch", bareBase], {
        cwd: diffCwd, env: diffEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (branch !== bareBase) throw new Error("branch expansion is not a literal name");
    } catch {
      throw parseError("--base requires a literal branch name (no options, refspecs or revision syntax)");
    }
    try {
      execFileSync("git", ["fetch", "--", "origin", `+refs/heads/${bareBase}:refs/remotes/origin/${bareBase}`], { cwd: diffCwd, env: { ...diffEnv, LC_ALL: "C", LANGUAGE: "C" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      const { message, stderr } = error as Error & { stderr?: unknown };
      throw Object.assign(parseError(`${BASE_FETCH_FAILED_BEFORE_PR}: cannot fetch origin ${bareBase}: ${message}`), { code: BASE_FETCH_FAILED_BEFORE_PR, recovery: sandboxFetchRecovery(String(stderr)) });
    }
    if (isResolvableRef(`origin/${bareBase}`, { cwd: diffCwd, env: diffEnv })) {
      const headFlagValue = sources.head;
      if (headFlagValue) {
        const branch = headFlagValue.trim().replace(/^[^:]*:/u, "");
        const found = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`].find((ref) => isResolvableRef(ref, { cwd: diffCwd, env: diffEnv }));
        if (!found) {
          throw Object.assign(
            parseError(`${HEAD_UNRESOLVABLE}: cannot resolve --head ${branch} locally or as origin/${branch}; run \`git fetch origin\` and retry`),
            { code: HEAD_UNRESOLVABLE },
          );
        }
        resolvedHead = found;
      }
      const commentDiscipline = await evaluateCommentDiscipline({
        base: `origin/${bareBase}`,
        head: resolvedHead,
        repoRoot: diffCwd,
        env: diffEnv,
      });
      if (commentDiscipline.outcome === "block") {
        warnings.push(`comment discipline flagged before PR creation (LOCAL-COMMENT-DISCIPLINE): ${commentDiscipline.reasons.join("; ")}. The ready flip refuses until fixed. Recovery: ${COMMENT_DISCIPLINE_RECOVERY}`);
      }
      const oid = (ref: string) => execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: diffCwd, env: diffEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (oid(resolvedHead) === oid("HEAD")) {
        const diagnostics = [];
        const log = { log: (...args: unknown[]) => diagnostics.push(args.join(" ")), error: (...args: unknown[]) => diagnostics.push(args.join(" ")) };
        const env = { ...diffEnv };
        const title = sources.title;
        if (title === null) delete env.DEVLOOPS_PR_TITLE;
        else env.DEVLOOPS_PR_TITLE = title;
        let code;
        try {
          const root = resolveRepoRoot(diffCwd);
          // `as`: the client calls only this one form of the overloaded execFile.
          const exec = (command: string, args: string[], options: object) => promisify(execFile)(command, args, { ...options, env });
          const git = createGitClient(root, exec as Parameters<typeof createGitClient>[1]);
          code = await validateChangelog({ root, base: `origin/${bareBase}`, env, log, git, requireHeadInputs: true });
        } catch (error) {
          diagnostics.push((error as Error).message);
          code = 1;
        }
        if (code !== 0) {
          warnings.push(`LIFECYCLE-CHANGELOG-COMPLETENESS: ${diagnostics.join("; ")}. CI (test:docs) stays the fail-closed check; fix the changelog note named above (see changes/README.md) before the ready flip`);
        }
        for (const line of diagnostics) if (line.startsWith("changelog completeness check skipped")) skipNotices.push(line);
      }
    }
  }
  // Issue-less lightweight: caller signals lightweight AND an explicit body
  // source (--body/--body-file) carries no closing keyword. A tracker-backed
  // lightweight PR (closing keyword present) never reaches the board — its
  // issue already owns the board entry. A null body (no explicit source) is
  // NOT classified issue-less: the body may come from elsewhere (editor,
  // template) and could carry a closing keyword this wrapper never saw, so it
  // fails toward not enqueuing and reports body-not-provided instead.
  const issueLess = lightweight && body !== null && !detectClosingKeyword(body);
  // FACADE-LINKED-PR-SINGLE-ARTIFACT — refuse to open a second PR
  // against an issue that already has an open same-repo linked PR (the closing
  // keyword in the body names the tracker issue). Issue-less lightweight PRs
  // carry no closing keyword and are exempt. After the base fetch, the
  // guard FAILS CLOSED on ambiguity (missing
  // --repo, or the GitHub API unavailable) rather than silently risking a
  // duplicate. A matching --allow-replacement-pr <prior> records the intent and
  // lets the replacement through.
  const closingIssue = issue ?? extractClosingIssueNumber(body);
  // A Refs slice body carries no closing reference; its slice issue is the linked issue for the body check.
  const refsSlice = extractSliceRef(body);
  const linkedIssue = closingIssue ?? (refsSlice?.keyword === "Refs" ? refsSlice.issue : null);
  if (linkedIssue !== null) {
    // Render the Acceptance criteria and Definition of done sections and the Merge conditions line from the issue
    // matrix before validation. The issue cannot be read without --repo, so a tracker-backed create without it is refused.
    const { repo } = sources;
    if (repo === null || repo.trim() === "") {
      throw parseError(`a tracker-backed PR (issue ${linkedIssue}) needs --repo to read the issue and render the Acceptance criteria and Definition of done sections. Recovery: rerun \`pr create\` with --repo <owner/name>`);
    }
    let rendered;
    try {
      rendered = await renderPrBodyFromIssue(
        { prBody: body, repo, issue: linkedIssue, recovery: "add or fix the Slice cell with `issue edit`, or fix the `[slice: <id>]` line in the --body-file and rerun `pr create`" },
        { env: runtime.env, ghCommand: runtime.ghCommand, runChild: runtime.runChild },
      );
    } catch (error) {
      throw parseError((error as Error).message);
    }
    if (rendered !== body) {
      // The render adds issue-authored text: rerun the closing reference guard on the body that reaches gh.
      const renderedHead = sources.head
        || resolveCurrentBranch({ cwd: runtime.cwd ?? process.cwd(), env: runtime.env ?? process.env });
      const renderedRefusal = resolveClosingRefMismatch({
        body: rendered,
        expectedIssue: issue !== null ? issue : extractIssueFromBranchSlug(renderedHead),
        allowCrossIssue: issue !== null ? false : allowCrossIssue,
      });
      if (renderedRefusal) {
        throw parseError(renderedRefusal);
      }
      body = rendered;
      // The last --body wins; a spike PR keeps its marker on the last line.
      ghArgs = [...ghArgs, "--body", spikeFile !== null && !hasSpikePrMarker(body) ? `${body}\n\n${SPIKE_PR_MARKER}\n` : body];
    }
    // PR-description spec contract at CREATE time: a tracker-backed PR (a
    // closing issue is present via --issue or a `Closes #N` keyword) must
    // independently carry the spec-of-record sections the ready boundary
    // requires. Run the SAME shared validateTrackerBackedPrBodySpec the ready
    // boundary uses so a non-conformant body warns here with identical
    // error codes; the ready flip refuses. One validator, run at both ends,
    // never drifting. A PR with no linked issue (neither a closing reference
    // nor a Refs slice line) is exempt.
    const prBodySpec = validateTrackerBackedPrBodySpec({ body: body ?? "", closingIssues: [linkedIssue] });
    if (!prBodySpec.ok) {
      warnings.push(`tracker-backed PR body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e) => e.code).join(", ")}); the ready flip refuses until the body independently carries Objective, In scope, Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #${linkedIssue}/Fixes #${linkedIssue} reference (or a Refs #${linkedIssue} [slice: <id>] line). Recovery: ${PR_BODY_SPEC_RECOVERY}`);
    }
  }
  if (closingIssue !== null) {
    const guard = await resolveLinkedPrGuard({
      repo: sources.repo,
      issue: closingIssue,
      allowReplacementPr,
      body,
      runtime,
    });
    if (guard.refusal) {
      throw parseError(guard.refusal);
    }
    if (guard.replaced) {
      runtime.stderr.write(`[create-pr] FACADE-LINKED-PR-SINGLE-ARTIFACT: opening replacement PR, replacing linked PR #${guard.replaced} for issue #${closingIssue}.\n`);
    }
  }
  // The operator's second-model request on the issue carries to its new PR (ADR 4177).
  if (issue !== null) {
    try {
      // A null repo makes the read throw, and the warning below reports it.
      const { issue: view } = await viewIssue({ repo: sources.repo as string, issue, fields: "labels" },{ env: runtime.env, signal: AbortSignal.timeout(ISSUE_LABEL_READ_TIMEOUT_MS) });
      if (view.labels.some((label: { name?: string }) => label.name === SECOND_MODEL_LABEL)) ghArgs = [...ghArgs, "--label", SECOND_MODEL_LABEL];
    } catch (error) {
      warnings.push(`could not read the labels of issue ${issue} (${(error as Error).message}); creating the PR without ${SECOND_MODEL_LABEL}. Only the operator adds that label.`);
    }
  }
  // Emit the skip notice only after every later wrapper check passed, so a refusal keeps stderr JSON-only.
  for (const line of skipNotices) runtime.stderr.write(`[create-pr] ${line}\n`);
  for (const line of warnings) runtime.stderr.write(`[create-pr] warning: ${line}\n`);
  let { code, stdout, stderr } = await spawnCreatePr(ghArgs, runtime, { captureStdout: issueLess });
  // GitHub can land the create and still return "Something went wrong": read the open PRs for the head once
  // before reporting a failure, so the caller never blind-retries into a duplicate PR.
  if (code !== 0 && stderr.includes("Something went wrong")) {
    const branch = sources.head?.trim().replace(/^[^:]*:/u, "") || resolveCurrentBranch({ cwd: runtime.cwd ?? process.cwd(), env: runtime.env ?? process.env });
    const { repo } = sources;
    // `gh pr list --head` ignores the owner: keep only PRs from the expected head owner (same-repo when no prefix).
    const headOwner = sources.head?.includes(":") ? sources.head.trim().split(":")[0] : "";
    const wantBase = typeof baseForDiff === "string" ? baseForDiff.trim().replace(/^origin\//u, "") : "";
    let found: ListedPr[] = [];
    let cause = branch ? "" : "the head branch could not be derived";
    if (branch) {
      try {
        const list = await (runtime.runChild ?? _runChild)("gh", ["pr", "list", ...(repo ? ["--repo", repo] : []), "--head", branch, "--state", "open", "--json", "number,url,baseRefName,headRepositoryOwner,isCrossRepository"], gitEnvNoDirOverrides(runtime.env ?? process.env));
        if (list.code !== 0) cause = "the open PR list could not be read";
        else {
          found = (JSON.parse(list.stdout) as ListedPr[]).filter((pr) => (!wantBase || pr.baseRefName === wantBase)
            && (headOwner ? pr.headRepositoryOwner?.login === headOwner : pr.isCrossRepository === false));
          if (found.length !== 1) cause = found.length === 0 ? "no open PR was found" : `found ${found.length} open PRs`;
        }
      } catch { cause = "the open PR list could not be read"; }
    }
    if (!cause && typeof found[0].url === "string") {
      runtime.stderr.write(`[create-pr] read-back: gh reported an error, but PR #${found[0].number} exists for ${branch}; treating the create as landed.\n`);
      stdout = `${found[0].url}\n`;
      runtime.stdout.write(stdout);
      code = 0;
    } else {
      // view-pr.mjs reads by number only, so name the found PRs; with none found, the read-back saw no open PR for the branch.
      const nums = found.filter((pr) => Number.isInteger(pr.number)).map((pr) => pr.number);
      const read = nums.length > 0
        ? `Read ${nums.map((n) => `PR #${n}`).join(" and ")} with view-pr.mjs --pr <number>`
        : `The read-back found no open PR for ${branch ?? "the current branch"}; read a PR you already know with view-pr.mjs --pr <number>`;
      throw Object.assign(new Error(`gh pr create failed with "Something went wrong"; ${cause || "the found PR has no url"} for ${branch ?? "the current branch"}`), {
        recovery: `${read} and rerun pr create only when no PR exists.`,
      });
    }
  }
  // ADR-TRIPWIRE-EARLY-SURFACE: report the tripwire and size budget once the PR
  // exists. Advisory only: a block never refuses creation.
  if (code === 0 && typeof baseForDiff === "string" && baseForDiff.trim().length > 0) {
    const surface: EarlySurface = runtime.evaluateEarlySurface ?? evaluateEarlySurface;
    const earlySurface = await surface({
      baseRefName: baseForDiff.trim().replace(/^origin\//u, ""),
      head: resolvedHead,
      prBody: body ?? "",
      repoRoot: runtime.cwd ?? process.cwd(),
      evaluateAdrTripwireFn: evaluateAdrTripwire,
      evaluatePrSizeBudgetFn: evaluatePrSizeBudget,
    });
    runtime.stdout.write(`${JSON.stringify(earlySurface)}\n`);
  }
  if (lightweight && code === 0 && (issueLess || body === null)) {
    const board = issueLess
      ? await enqueueIssuelessLightweightPr({
          repo: sources.repo,
          prNumber: parsePrNumberFromOutput(stdout),
          cwd: runtime.cwd ?? process.cwd(),
          env: runtime.env ?? process.env,
          runChild: runtime.runChild ?? _runChild,
        })
      : { enqueued: false, reason: "body-not-provided" };
    if (!board.enqueued) {
      runtime.stderr.write(`[create-pr] Board note: PR not enqueued (${board.reason}).\n`);
    }
    runtime.stdout.write(`${JSON.stringify({ board })}\n`);
  }
  return code;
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
  parse: (argv) => ({ help: argv.includes("--help") || argv.includes("-h"), argv }),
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
