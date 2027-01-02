#!/usr/bin/env node
/**
 * `issue create` (ARTIFACT-TRIAGE-START-ORDER, The order of filing): the one command that files issues. It searches for
 * duplicates, reads the judge verdicts of a finding, writes the drafts file, requires the operator yes that the basis
 * needs, creates each issue with its level label and posts the comment. A rerun files nothing twice.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { resolvePriorities } from "@dev-loops/core/config";
import { buildFilingQuestion, issueDraftsPath } from "@dev-loops/core/github/ask-merge-approval";
import { isTrustedGraphqlComment } from "@dev-loops/core/github/comment-trust";
import { createIssue, FILING_BASES, viewIssue } from "@dev-loops/core/github/issue-ops";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { draftDigest, duplicateCandidates, FILING_CONFIRMATION_LINE, findTriageVerdict, parseIssueDraft, readTriageComments, renderDraftsFile, sameIssueText, searchFiledIssues } from "@dev-loops/core/loop/issue-triage";
import { readDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { runChild, shellQuote } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { findDraftTriagePlan } from "../loop/emit-judge-work-order.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";
import { WorkOrderRefusal } from "./_work-order-protocol.mjs";
import { commentIssue } from "./comment-issue.mjs";
import { enqueueBoardItem } from "./create-pr.mjs";
import { buildVerdictCommentBody, readTriageDelivery, Refusal, requireOperatorYes } from "./triage-issue.mjs";

const NEW_FORM = "create-issue.mjs --repo <owner/name> --draft <path>... [--basis <finding|operator|epic|recurring>] [--operator-answer-file <path>]";
const USAGE = `Usage: ${NEW_FORM}
File issues from draft files. A draft is a JSON file { "title", "body", "milestone"? }. This is the only command that
creates an issue (ARTIFACT-TRIAGE-START-ORDER).
  --basis finding     (default) a finding of a review, grill, runner, retro or the debt tool. Each draft needs the
                      verdict of emit-judge-work-order.mjs --triage-draft, and the call needs the operator yes.
  --basis operator    an issue that the operator asked for. No judge before filing; needs the operator yes.
  --basis epic        children of an epic that the operator approved. One yes covers all drafts of the call.
  --basis recurring   the five recurring release issues. Standing authorization; no yes.
The command writes tmp/issue-drafts/<sha256>.md in the main checkout. The yes answers
\`Approve filing for <owner/name> of tmp/issue-drafts/<sha256>.md?\`. Claude Code reads the signed record of the ask
hook. Pi and Codex read --operator-answer-file { question, option, answer }.
A rerun files nothing twice: it finds a filed draft by title and body, repeats the board add and posts a missing comment.
The options --title, --body, --body-file, --milestone, --label and --assignee are removed: a call with one files
nothing and names this form.
Output: { ok, repo, basis, draftsPath, issues: [{ issueNumber, url, title, level, created, commented, candidates, board }] }
A refusal creates nothing and prints { ok: false, refusal, error, recovery }, and for a missing yes also
{ question, options, draftsPath, drafts, candidates }.
Exit codes: 0 filed, 1 refused or a failed GitHub read or write, 2 usage error, 3 refused comment-trust config load.`;

// A call with a removed option files nothing and names the new form.
const REMOVED_OPTIONS = ["title", "body", "body-file", "milestone", "label", "assignee"];
const CLI_OPTIONS = {
  repo: { type: "string" }, draft: { type: "string", multiple: true }, basis: { type: "string" }, "operator-answer-file": { type: "string" },
  ...Object.fromEntries(REMOVED_OPTIONS.map((name) => [name, { type: "string", multiple: true }])),
  help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
};

async function readDrafts(paths, cwd) {
  const drafts = [];
  for (const draftPath of paths) {
    const file = path.resolve(cwd, draftPath);
    try {
      const draft = parseIssueDraft(await readFile(file, "utf8"));
      drafts.push({ ...draft, file, digest: draftDigest(draft) });
    } catch (error) {
      throw new Refusal("invalid_draft", `--draft ${draftPath} is no usable draft: ${error.message}`, "write the draft as a JSON file {title, body, milestone?}, then re-run the same issue create command");
    }
  }
  if (drafts.some((draft, index) => drafts.findIndex((other) => sameIssueText(other, draft)) !== index)) {
    throw new Refusal("duplicate_draft", "two drafts of this call have the same title and body", "pass each draft once");
  }
  return drafts;
}

// The open issue that already holds a draft (title and body), lowest number first, or null.
async function findFiled(repo, draft, issues, io) {
  const sameTitle = issues.filter((issue) => issue.state === "open" && issue.title.trim() === draft.title).sort((a, b) => a.number - b.number);
  for (const { number } of sameTitle) {
    const { issue } = await viewIssue({ repo, issue: number, fields: "title,body" }, io);
    if (sameIssueText(issue, draft)) return number;
  }
  return null;
}

// Step 2 for a finding: the verdict of the newest order of this draft digest, with its pull receipt.
async function readDraftVerdict({ repo, draft, repoRoot, env }) {
  const emit = renderCliText(`node <dev-loops-package-root>/scripts/loop/emit-judge-work-order.mjs --repo ${repo} --triage-draft ${shellQuote(draft.file)}`, { env });
  const reemit = `the dev-loop coordinator runs \`${emit}\`, dispatches the judge with the printed dispatchPrompt, then re-runs the same issue create command`;
  const found = await findDraftTriagePlan({ repo, digest: draft.digest, tmpRoots: resolveLedgerCheckouts(repoRoot).map((root) => path.join(root, "tmp")) });
  if (!found) throw new Refusal("verdict_missing", `draft ${draft.file} has no judge order, and a finding needs a judge verdict before it is filed`, reemit);
  const { plan, planPath } = found;
  const order = plan.workOrder;
  if (order?.target?.draft !== draft.digest || !order.issue || !sameIssueText(order.issue, draft) || !Array.isArray(order.candidates) || typeof order.outputRefs?.[0] !== "string") {
    throw new Refusal("plan_integrity", `${planPath} is no judge order of draft ${draft.file}`, reemit);
  }
  const verdict = await readTriageDelivery({ plan, planPath, repoRoot, receiptTmpRoot: resolveGateArtifactTmpRoot(repoRoot), reemit, rerun: "re-run the same issue create command" });
  return { verdict, execution: plan.executionIdentity, pinned: order.candidates.map((candidate) => candidate.number), reemit };
}

// Every condition of one finding, checked before the first creation. A filed draft needs only an accepting verdict.
function checkFinding({ draft, verdict, pinned, reemit, candidates, priorities }) {
  const { decision, level, reason } = verdict;
  if (decision === "duplicate") throw new Refusal("verdict_duplicate", `the judge calls draft ${draft.file} a duplicate: ${reason}`, "post the finding as a comment on the existing issue with scripts/github/comment-issue.mjs; the draft file stays");
  if (decision !== "accept") throw new Refusal("verdict_refused", `the judge refused draft ${draft.file}: ${reason}`, "post the finding as a comment on an existing issue, or change the draft and have it judged again; the draft file stays");
  if (draft.filed !== null) return;
  if (!priorities[level]) throw new Refusal("unmapped_level", `the level ${level} of draft ${draft.file} has no label in the .devloops priorities map`, `add ${level} to the top-level priorities key of .devloops, then re-run the same issue create command`);
  const fresh = candidates.filter((candidate) => !pinned.includes(candidate.number));
  if (fresh.length > 0) throw new Refusal("new_candidate", `the search found candidate(s) ${fresh.map((c) => `#${c.number}`).join(", ")} that the verdict of draft ${draft.file} does not answer`, reemit);
}

// The drafts file is named by the sha256 of its bytes, below the main checkout.
async function writeDraftsFile(repoRoot, content) {
  const digest = createHash("sha256").update(content).digest("hex");
  const draftsPath = path.join(path.dirname(resolveGateArtifactTmpRoot(repoRoot)), issueDraftsPath(digest));
  await mkdir(path.dirname(draftsPath), { recursive: true });
  const temp = `${draftsPath}.tmp-${process.pid}`;
  await writeFile(temp, content, "utf8");
  await rename(temp, draftsPath);
  return { digest, draftsPath };
}

const hasFilingComment = (comments, issue) => findTriageVerdict(comments, issue) !== null
  || comments.some((comment) => isTrustedGraphqlComment(comment) && String(comment.body ?? "").split(/\r?\n/, 1)[0] === FILING_CONFIRMATION_LINE);

export async function fileIssues({ repo, draftPaths, basis = "finding", answerFile, cwd = process.cwd(), env = process.env, run = runChild, detectOriginSlug = detectRepoSlug }) {
  const io = { env, run };
  const repoRoot = resolveRepoRoot(cwd);
  const drafts = await readDrafts(draftPaths, cwd);
  const settings = readDevloopsSettings(repoRoot);
  if (settings.error) throw new Refusal("config_invalid", settings.error, "fix .devloops, then re-run the same issue create command");
  const priorities = resolvePriorities(settings.priorities);

  let issues;
  try {
    issues = await searchFiledIssues({ repo }, io);
    for (const draft of drafts) draft.filed = await findFiled(repo, draft, issues, io);
  } catch (error) {
    throw new Refusal("search_failed", `the duplicate search failed (${error.message}), so nothing was filed`, "re-run the same issue create command once GitHub is reachable");
  }
  // An open issue that holds any draft of this call is no duplicate for any of them.
  const own = new Set(drafts.map((draft) => draft.filed));
  const others = issues.filter((issue) => !own.has(issue.number));

  for (const draft of drafts) {
    draft.candidates = duplicateCandidates(draft.title, others);
    draft.level = null;
    if (basis !== "finding") {
      const equal = draft.candidates.find((candidate) => candidate.equalTitle);
      if (equal) throw new Refusal("equal_title", `issue #${equal.number} has the title of draft ${draft.file}`, `post the text as a comment on #${equal.number} with scripts/github/comment-issue.mjs, or file a draft with another title`);
      continue;
    }
    const read = await readDraftVerdict({ repo, draft, repoRoot, env });
    checkFinding({ draft, ...read, candidates: draft.candidates, priorities });
    Object.assign(draft, { verdict: read.verdict, execution: read.execution, level: read.verdict.level === "none" ? null : read.verdict.level });
  }

  const { digest, draftsPath } = await writeDraftsFile(repoRoot, renderDraftsFile({ repo, basis, drafts }));
  if (basis !== "recurring") {
    const command = renderCliText(`node <dev-loops-package-root>/cli/index.mjs issue create --repo ${repo} --basis ${basis} ${drafts.map((draft) => `--draft ${shellQuote(draft.file)}`).join(" ")}`, { env });
    await requireOperatorYes({
      question: buildFilingQuestion({ repo, digest }), command, answerFile, cwd, env,
      extra: {
        draftsPath,
        drafts: drafts.map(({ level, milestone, title }) => ({ basis, level: level ?? "none", milestone, title })),
        candidates: drafts.flatMap((draft) => draft.candidates),
      },
    });
  }

  // The board belongs to the current checkout's repository: an issue of another repository must not land on it.
  const originSlug = detectOriginSlug(cwd);
  const crossRepo = originSlug !== null && !repoSlugEquals(originSlug, repo);
  const filed = [];
  for (const draft of drafts) {
    const created = draft.filed === null;
    let issueNumber = draft.filed;
    let url = `https://github.com/${repo}/issues/${issueNumber}`;
    if (created) {
      const label = draft.level ? priorities[draft.level] : null;
      try {
        ({ issueNumber, url } = await createIssue({ repo, basis, title: draft.title, body: draft.body, ...(draft.milestone ? { milestone: draft.milestone } : {}), labels: label ? [label] : [], assignees: ["@me"] }, io));
      } catch (error) {
        if (!label || !error.message.includes(`'${label}' not found`)) throw error;
        throw new Refusal("label_missing", error.message, renderCliText(`create the label with \`node <dev-loops-package-root>/scripts/github/create-label.mjs --repo ${repo} --name ${shellQuote(label)}\`, then re-run the same issue create command`, { env }));
      }
    }
    // QUEUE-BOARD-LINKED: idempotent and fail-open, so a board outage never blocks a filing.
    const board = crossRepo ? { enqueued: false, reason: "cross-repo" } : await enqueueBoardItem({ repo, itemNumber: issueNumber, column: "Backlog", cwd, env, runChild: run });
    let commented = false;
    // Step 5: the verdict, and the yes below it. A recurring filing has neither.
    if (basis !== "recurring" && (created || !hasFilingComment(await readTriageComments({ repo, issue: issueNumber }, io), issueNumber))) {
      const body = draft.verdict
        ? `${buildVerdictCommentBody({ issue: issueNumber, decision: draft.verdict.decision, level: draft.level, execution: draft.execution, verdict: draft.verdict })}\n\n${FILING_CONFIRMATION_LINE}`
        : FILING_CONFIRMATION_LINE;
      // Without a verdict the fixed yes text is the first line, so no loop marker goes above it.
      await commentIssue({ repo, issue: issueNumber, body, operatorInput: !draft.verdict }, io);
      commented = true;
    }
    filed.push({ issueNumber, url, title: draft.title, level: draft.level ?? "none", created, commented, candidates: draft.candidates, board });
  }
  return { ok: true, repo, basis, draftsPath, issues: filed };
}

// A problem of the call itself, or null.
function usageProblem({ repo, draft, basis }) {
  if (!repo || !draft?.length) return "issue create needs --repo <owner/name> and at least one --draft <path>";
  if (basis !== undefined && !FILING_BASES.includes(basis)) return `--basis is one of ${FILING_BASES.join(", ")}`;
  try {
    parseRepoSlug(repo);
  } catch (error) {
    return error.message;
  }
  return null;
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, env = process.env, run, cwd = process.cwd(), detectOriginSlug } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: [...argv], options: CLI_OPTIONS }));
  } catch (error) {
    try {
      rethrowParseArgsError(error, { help: true });
    } catch (usageError) {
      stderr.write(`${formatCliError(usageError)}\n`);
      return 2;
    }
  }
  if (values.help) {
    stdout.write(`${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`);
    return 0;
  }
  const emit = (payload) => emitResult(payload, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  // Reject a bad --jq or --fields before any GitHub write, so a retry never follows a filing that succeeded.
  const outputError = preflightJqFilter(values.jq, { stderr }) ?? preflightFieldsSpec(values.fields, { jq: values.jq, silent: values.silent, stderr });
  if (outputError !== undefined) return outputError;
  const removed = REMOVED_OPTIONS.filter((name) => values[name] !== undefined);
  if (removed.length > 0) {
    return emit({ ok: false, refusal: "removed_option", error: `issue create no longer takes --${removed.join(", --")}, so nothing was filed`, recovery: `write each issue as a JSON draft file {title, body, milestone?} and run \`${NEW_FORM}\`` });
  }
  const problem = usageProblem(values);
  if (problem) {
    stderr.write(`${problem}\n${USAGE}\n`);
    return 2;
  }
  try {
    return emit(await fileIssues({
      repo: values.repo, draftPaths: values.draft, basis: values.basis, answerFile: values["operator-answer-file"],
      cwd, env, ...(run ? { run } : {}), ...(detectOriginSlug ? { detectOriginSlug } : {}),
    }));
  } catch (error) {
    if (error instanceof Refusal || error instanceof WorkOrderRefusal) return emit({ ok: false, refusal: error.refusal, error: error.message, recovery: error.recovery, ...error.extra });
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseArgs({ args: process.argv.slice(2), options: CLI_OPTIONS }).values.help);
  runCli().then((code) => { process.exitCode = code; });
}
