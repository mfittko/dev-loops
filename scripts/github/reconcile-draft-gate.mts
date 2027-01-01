#!/usr/bin/env node
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { zeroSeverityCounts } from "@dev-loops/core/loop/gate-fanin";
import { detectCheckpointEvidence } from "./detect-checkpoint-evidence.mts";
import { upsertCheckpointVerdict } from "./upsert-checkpoint-verdict.mts";
// convertPrToDraft/markPrReady live in their own module (no dependency on this
// file or upsert-checkpoint-verdict.mjs) so both callers can import them
// statically without a circular reference back to upsert-checkpoint-verdict.mjs
// — see _draft-transition.mjs's header comment for the deadlock that reference
// caused (#1455).
import { convertPrToDraft, markPrReady } from "./_draft-transition.mts";
import { readPrChecks } from "@dev-loops/core/github/ci-reads";
import { named } from "@dev-loops/core/github/pr-writes";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { cliError } from "@dev-loops/core/loop/cli-command";
const USAGE = `Usage: reconcile-draft-gate.mjs --repo <owner/name> --pr <number>
Optional/manual recovery tool for an already non-draft PR when you want to
retroactively record clean \`draft_gate\` evidence.
Converts the PR to draft, validates the head, posts a reconciling clean
draft_gate comment, then marks the PR ready for review again.
This posts an INLINE verdict — it can only reconcile a PR that qualifies for
the light-mode carve-out (localImplementation.lightMode, under
maxFiles/maxLines, no gate:full label). When gates.requireFanoutEvidence is
enabled and the PR is over that threshold, the reconciling post is refused:
run \`dev-loops pr convert-to-draft\`, post the real gate with
\`dev-loops gate upsert-verdict --gate draft_gate --execution-mode
fanout_fanin\` backed by a findings-log ledger from \`dev-loops gate
write-findings-log\`, then \`dev-loops pr ready-for-review\` (or \`dev-loops pr
restore-ready\` if CI is blocking) — instead of reconciling.
Fail-closed guards:
  - Refuses to reconcile if any draft_gate evidence already exists on the PR.
  - Refuses ("reviews read failed") and writes nothing when the PR reviews cannot
    be read. Recovery: rerun the command once the reviews read succeeds.
  - Refuses ("Viewer lookup failed") and writes nothing when a comment or review
    needs the viewer lookup and \`gh api user\` fails. Recovery: make
    \`gh api user\` return the login that posts gate verdicts (check it with
    \`gh auth status\`; an installation token such as GITHUB_TOKEN cannot read
    it), then rerun the command.
  - Requires CI to be green on the current head SHA before posting the
    reconciling gate comment unless config disables \`gates.draft.requireCi\`.
  - Refuses when the PR does not qualify for the light-mode inline carve-out
    and \`gates.requireFanoutEvidence\` is enabled (see above).
Required:
  --repo <owner/name>   Repository slug (e.g. owner/repo)
  --pr <number>         Pull request number
Output (stdout, JSON):
  {
    "ok": true,
    "action": "reconciled",
    "repo": "owner/repo",
    "pr": 17,
    "headSha": "abc1234",
    "currentHeadSha": "abc1234",
    "commentId": 101,
    "commentUrl": "https://github.com/owner/repo/pull/17#pullrequestreview-101"
  }
  (commentId/commentUrl identify the posted gate verdict review; a legacy
  verdict issue comment corrected in place yields an #issuecomment- URL.)
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
  { "ok": false, "error": "..." }
  { "ok": false, "error": "...", "recovery": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success — PR was reconciled and gate evidence posted
  1  Argument error, gh failure, or unrecoverable state
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const parseError = buildParseError(USAGE);
type PullRequestCheck = Awaited<ReturnType<typeof readPrChecks>>[number];
type CliOptions = { help: boolean; repo?: string; pr?: number; jq?: string; silent?: boolean; fields?: string };

export function parseReconcileDraftGateCliArgs(argv: string[]) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, pr: { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: CliOptions = { help: false };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const missing = (["repo", "pr"] as const).filter((key) => options[key] === undefined);
  if (missing.length > 0) {
    throw parseError("reconcile-draft-gate requires --repo and --pr");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
function summarizeBlockingChecks(blockingChecks: PullRequestCheck[]) {
  return blockingChecks
    .map((check) => `${check.name || "unnamed-check"}=${check.bucket}`)
    .join(", ");
}
// The deadline of the check read.
const API_DEADLINE_MS = 60_000;

async function checkCiStatus({ repo, pr, headSha }: { repo: string; pr: number; headSha: string }, { env }: { env: NodeJS.ProcessEnv }) {
  const checks = await readPrChecks({ repo, pr }, { env, signal: AbortSignal.timeout(API_DEADLINE_MS) }).catch(named(`Failed to check PR #${pr} CI status`));
  if (checks.length === 0) {
    return { status: "none", blockingSummary: `No CI/check runs were reported for PR #${pr} head ${headSha.slice(0, 7)}.` };
  }
  const blockingChecks = checks.filter((check) => !["pass", "skipping"].includes(check.bucket));
  return {
    status: blockingChecks.length === 0 ? "success" : "blocked",
    blockingSummary: blockingChecks.length === 0
      ? null
      : `Blocking CI/check state on head ${headSha.slice(0, 7)}: ${summarizeBlockingChecks(blockingChecks)}.`,
  };
}

// The shared post-time fan-out enforcement predicate (evaluateInlineFanoutMode,
// detect-checkpoint-evidence.mjs) always includes this phrase in its rejection
// message. This tool only ever posts an inline verdict, so once a PR is over
// the light-mode threshold it can never synthesize qualifying evidence — that
// refusal is correct, not a bug in this tool, but a bare "inline gate
// verdicts are not accepted" leaves the operator without a recovery path.
const FANOUT_REFUSAL_MARKER = "inline gate verdicts are not accepted";
function isFanoutRefusalError(error: unknown): error is Error {
  return error instanceof Error && error.message.includes(FANOUT_REFUSAL_MARKER);
}
function withFanoutRefusalGuidance(error: unknown, { repo, pr, headSha, env }: { repo: string; pr: number; headSha: string; env: NodeJS.ProcessEnv }) {
  if (!isFanoutRefusalError(error)) return error;
  const repoArg = repo ? `--repo ${repo} --pr ${pr}` : "--repo <repo> --pr <pr>";
  const headShaArg = headSha || "<current head>";
  return cliError(
    `${error.message} reconcile-draft-gate only completes for a PR under the light-mode threshold ` +
    `(it can only synthesize an inline verdict); this PR needs an actual fan-out gate run — run ` +
    `\`dev-loops pr convert-to-draft ${repoArg}\`, post \`dev-loops gate upsert-verdict ${repoArg} ` +
    `--gate draft_gate --head-sha ${headShaArg} --execution-mode fanout_fanin --findings-ledger ` +
    `<path from write-findings-log>\` backed by a findings-log ledger from \`dev-loops gate ` +
    `write-findings-log\` for the current head, then \`dev-loops pr ready-for-review ${repoArg}\` (or ` +
    `\`dev-loops pr restore-ready ${repoArg}\` if CI is blocking), instead of reconciling.`,
    { env },
  );
}
export async function reconcileDraftGate(options: CliOptions, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild = defaultRunChild } = {}) {
  // The parser requires both.
  const { repo, pr } = options as { repo: string; pr: number };
  const transition = { env, ghCommand, runChild, repoRoot, coordinationSnapshotRoot: undefined };
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const draftGateConfig = resolveGateConfig(config, "draft");
  const initialEvidence = await detectCheckpointEvidence(
    { repo: options.repo!, pr: options.pr! }, // the parser requires both
    { env, ghCommand, runChild, cwd: repoRoot, requireViewer: true }
  );
  const headSha = initialEvidence.currentHeadSha;
  if (!headSha) {
    throw new Error(`Could not resolve current head SHA for PR #${options.pr}`);
  }
  if (initialEvidence.reviewsReadFailed === true) {
    throw Object.assign(
      new Error(`PR #${options.pr} reviews read failed, so existing draft_gate evidence is unknown. Refusing to write.`),
      { recovery: `rerun dev-loops-run scripts/github/reconcile-draft-gate.mjs --repo ${options.repo} --pr ${options.pr} once the PR reviews can be read` },
    );
  }
  if (initialEvidence.draftGate?.visible) {
    throw new Error(
      `PR #${options.pr} already has a visible draft_gate comment (verdict: ` +
      `${initialEvidence.draftGate.verdict || "unknown"}). Refusing to overwrite existing ` +
      `evidence. Reconcile manually or clear the existing comment first.`
    );
  }
  if (initialEvidence.draftGateMarker?.visible) {
    throw new Error(
      `PR #${options.pr} already has a visible draft_gate marker. Refusing to overwrite ` +
      `existing evidence. Reconcile manually or clear the existing marker first.`
    );
  }
  if (draftGateConfig.requireCi) {
    const ciStatus = await checkCiStatus({ repo, pr, headSha }, { env });
    if (ciStatus.status !== "success") {
      throw new Error(
        `PR #${options.pr} CI is not green. ${ciStatus.blockingSummary || "No successful check state was confirmed."} ` +
        `Refusing to post a clean draft_gate comment. Fix CI first.`
      );
    }
  }
  const draftConversion = await convertPrToDraft({ repo, pr }, transition);
  let gateResult;
  try {
    gateResult = await upsertCheckpointVerdict({
      repo: options.repo,
      pr: options.pr,
      gate: "draft_gate",
      headSha,
      verdict: "clean",
      // This tool only ever posts an INLINE verdict, so it can only satisfy
      // requireFanoutEvidence for a PR that qualifies for the light-mode
      // carve-out (under threshold, no gate:full label, lightMode enabled).
      // Declare both explicitly: executionMode so the candidate marker carries
      // it, and inlineReason so evaluateInlineFanoutMode's light-mode acceptance
      // clause (non-empty inlineReason) can actually hold — without these the
      // documented under-threshold recovery path is unreachable (the post is
      // always refused, even for a 1-file/2-line micro-PR).
      executionMode: "inline_single_agent",
      inlineReason: draftGateConfig.requireCi
        ? "reconcile-draft-gate: light-mode under-threshold PR, inline verdict (CI green)"
        : "reconcile-draft-gate: light-mode under-threshold PR, inline verdict (CI optional by config)",
      findingsSeverityCounts: zeroSeverityCounts(),
      findingsSummary: draftGateConfig.requireCi
        ? "Reconciled non-draft PR — draft gate auto-reconciled (CI green)."
        : "Reconciled non-draft PR — draft gate auto-reconciled (CI optional by config).",
      nextAction: "mark ready for review",
    }, { env, ghCommand, repoRoot, runChild });
  } catch (error) {
    if (draftConversion.alreadyDraft !== true) {
      try {
        await markPrReady({ repo, pr }, transition);
      } catch {
      }
    }
    throw withFanoutRefusalGuidance(error, { repo, pr, headSha, env });
  }
  await markPrReady({ repo, pr }, transition);
  return {
    ok: true,
    action: "reconciled",
    repo: options.repo,
    pr: options.pr,
    headSha: gateResult.headSha || headSha,
    currentHeadSha: gateResult.currentHeadSha || headSha,
    commentId: gateResult.commentId,
    commentUrl: gateResult.commentUrl,
  };
}
async function main() {
  let options;
  try {
    options = parseReconcileDraftGateCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent }) ?? preflightJqFilter(options.jq);
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  try {
    const result = await reconcileDraftGate(options);
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseReconcileDraftGateCliArgs(process.argv.slice(2)).help);
  await main();
}
