#!/usr/bin/env node
import { parseArgs } from "node:util";
import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { flattenPaginatedSlurp } from "@dev-loops/core/github/gh";
import { listIssueComments } from "@dev-loops/core/github/pr-reads";
import { loadDevLoopConfig, resolveGatePostFindingsComments } from "@dev-loops/core/config";
// Severity vocabulary and its most-urgent-first ordering are owned by finding.mts (re-exported by gate-fanin).
import { SEVERITY_ORDER, VALID_SEVERITIES, UNJUDGED_DISPOSITION, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { resolveFindingsInput } from "./_findings-input.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { buildFindingsMarker, createComment, findMarkedComment, renderBoundedFindingsCommentBody, updateComment } from "./_comment-text.mts";
import { normalizeGate as normalizeGateShared, normalizeHeadSha as normalizeHeadShaShared } from "./_gate-names.mts";

const USAGE = `Usage: post-gate-findings.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate> --head-sha <sha> (--findings <json> | --findings-file <path>)
Post (or idempotently update) a visible, marker-tagged PR issue comment that lists the
consolidated gate fan-out findings, grouped by severity. The comment is idempotent
per gate: there is exactly one comment per gate, updated in place on each run
(the reviewed head is shown in the body) instead of duplicating it.

The disposition ledger (write-gate-findings-log.mjs) is the durable source of truth and is
written regardless of this comment; this comment is an opt-in SECOND surface, not guaranteed
to carry every finding of a large round on its own — a round large enough to exceed GitHub's
per-comment character limit degrades by dropping least-urgent findings first, naming what was
omitted and pointing back at the ledger for the complete record. It no-ops unless
gates.postFindingsComments is set to true in config.

Required:
  --repo <owner/name>
  --pr <number>
  --gate <draft_gate|pre_approval_gate>
  --head-sha <sha>                 Current head SHA or hexadecimal prefix
  --findings <json>                JSON array of findings in the findings-log shape
                                   ([{severity, angle, summary, disposition?, files?}])
  --findings-file <path>           Read the --findings JSON array from a file instead of an
                                   inline argument (mutually exclusive with --findings; identical validation)
Output (stdout, JSON):
  { "ok": true, "action": "created"|"updated"|"noop"|"skipped",
    "omittedFindingsCount": <number> (present only when the render degraded to fit
    GitHub's comment length limit), ... }

${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, gh failure, or the round cannot be rendered within the comment
     length limit even with every finding dropped, nor with only its single
     most-urgent finding kept (fails closed rather than posting a truncated or
     partial record)
  2  Invalid --jq filter`.trim();

const parseError = buildParseError(USAGE);

/** One validated finding of the findings JSON. */
type Finding = { severity: string; angle: string; summary: string; files?: string[]; disposition?: string; judgeDisposition?: string; remedyKind?: string; judgeRationale?: string };
type PostOptions = { help?: boolean; repo: string; pr: number; gate: string; headSha: string; findings?: string; findingsFile?: string; jq?: string; silent?: boolean; fields?: string };

const normalizeGate = normalizeGateShared;
const normalizeHeadSha = normalizeHeadShaShared;

// parseRepoSlug enforces owner/name structure and rejects unsafe segments
// (".", "..", slashes, whitespace); re-thrown as parseError to keep the CLI
// usage banner.
function validateRepo(repo: string) {
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return repo;
}

// Shared by --findings and --findings-file so both get identical validation.
function validateFindingsArray(parsed: any, flagLabel: string) {
  if (!Array.isArray(parsed)) {
    throw parseError(`${flagLabel} must be a JSON array`);
  }
  return parsed.map((f: any, i: number) => {
    if (!f || typeof f !== "object") {
      throw parseError(`${flagLabel}[${i}] must be an object`);
    }
    f = { ...f, severity: normalizeSeverity(f.severity) };
    if (!f.severity || !VALID_SEVERITIES.has(f.severity)) {
      throw parseError(`${flagLabel}[${i}].severity must be one of: ${SEVERITY_ORDER.join(", ")}`);
    }
    if (!f.angle || typeof f.angle !== "string" || f.angle.trim().length === 0) {
      throw parseError(`${flagLabel}[${i}].angle is required`);
    }
    if (!f.summary || typeof f.summary !== "string" || f.summary.trim().length === 0) {
      throw parseError(`${flagLabel}[${i}].summary is required`);
    }
    const entry: Finding = {
      severity: f.severity,
      angle: f.angle.trim(),
      summary: f.summary.trim(),
    };
    if (Array.isArray(f.files)) {
      entry.files = f.files.filter((x: any) => typeof x === "string" && x.trim().length > 0).map((x: any) => x.trim());
    }
    if ("disposition" in f && typeof f.disposition === "string" && f.disposition.trim().length > 0) {
      entry.disposition = f.disposition.trim();
    } else {
      entry.disposition = UNJUDGED_DISPOSITION;
    }
    // Preserve the judge's relevance-based dispositions: without this,
    // the judge suffix in renderFindingsCommentBody is unreachable dead code.
    if (f.remedyKind !== undefined && f.remedyKind !== "evidence_only" && f.remedyKind !== "pr_body") throw parseError(`${flagLabel}[${i}].remedyKind must be one of: evidence_only, pr_body`);
    if (typeof f.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0) {
      entry.judgeDisposition = f.judgeDisposition.trim();
      if (f.remedyKind !== undefined) entry.remedyKind = f.remedyKind;
    }
    if (typeof f.judgeRationale === "string" && f.judgeRationale.trim().length > 0) {
      entry.judgeRationale = f.judgeRationale.trim();
    }
    return entry;
  });
}

export function parseFindings(raw: string) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw parseError("--findings must be valid JSON");
  }
  return validateFindingsArray(parsed, "--findings");
}

// Shared plumbing lives in _findings-input.mjs; validateFindingsArray above is
// the injected element validator.
function resolveFindings(options: PostOptions) {
  return resolveFindingsInput(options, { parseError, validate: validateFindingsArray });
}

export function parsePostGateFindingsCliArgs(argv: string[]) {
  const options: Partial<PostOptions> & { help: boolean } = {
    help: false,
    repo: undefined,
    pr: undefined,
    gate: undefined,
    headSha: undefined,
    findings: undefined,
    findingsFile: undefined,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "head-sha": { type: "string" },
      findings: { type: "string" },
      "findings-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options as PostOptions; // cast: a caller checks `help` before it reads another key.
    }
    if (token.name === "repo") {
      options.repo = validateRepo(requireTokenValue(token, parseError).trim());
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "gate") {
      const gate = normalizeGate(requireTokenValue(token, parseError));
      if (!gate) throw parseError("--gate must be draft_gate or pre_approval_gate");
      options.gate = gate;
      continue;
    }
    if (token.name === "head-sha") {
      const sha = normalizeHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError("--head-sha must be a 7-64 character hex SHA");
      options.headSha = sha;
      continue;
    }
    if (token.name === "findings") {
      options.findings = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "findings-file") {
      const findingsFile = requireTokenValue(token, parseError).trim();
      if (findingsFile.length === 0) {
        throw parseError("--findings-file requires a non-empty path");
      }
      options.findingsFile = findingsFile;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const missing = (["repo", "pr", "gate", "headSha"] as const)
    .filter(k => options[k] === undefined);
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  if (options.findings === undefined && options.findingsFile === undefined) {
    throw parseError("Missing required arguments: findings (pass --findings <json> or --findings-file <path>)");
  }
  if (options.findings !== undefined && options.findingsFile !== undefined) {
    throw parseError("--findings and --findings-file are mutually exclusive; pass only one");
  }
  return options as PostOptions; // cast: the `missing` check above refused each missing required key.
}

export { flattenPaginatedSlurp, listIssueComments };

export async function postGateFindings(options: PostOptions, { env = process.env, ghCommand = "gh", repoRoot = process.cwd() } = {}) {
  // resolveFindings returns `{ findings, overallVerdict }`; this script only
  // posts the visible comment and drops `overallVerdict` here — only
  // write-gate-findings-log.mjs persists it to the ledger.
  const { findings } = await resolveFindings(options);
  // loadDevLoopConfig never throws; a non-empty errors array means the config
  // could not be loaded/validated, so log it (stderr) and fall back to
  // default behavior rather than trust a malformed/partial config object.
  const { config: loadedConfig, errors: configErrors } = await loadDevLoopConfig({ repoRoot });
  let config: typeof loadedConfig | null = loadedConfig;
  if (Array.isArray(configErrors) && configErrors.length > 0) {
    process.stderr.write(
      `post-gate-findings: dev-loop config could not be loaded/validated; using default behavior. errors=${JSON.stringify(configErrors)}\n`,
    );
    config = null;
  }
  if (!resolveGatePostFindingsComments(config)) {
    return {
      ok: true,
      action: "skipped",
      reason: "gates.postFindingsComments is not true",
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.headSha,
      findingsCount: findings.length,
    };
  }
  // Normalized the same way renderBoundedFindingsCommentBody normalizes gate,
  // so this comment-search marker always agrees with the one rendered into
  // desiredBody — true only because gate is a closed, two-value vocabulary.
  const marker = buildFindingsMarker({ gate: normalizeGate(options.gate) });
  // Fails closed (throws) when the round cannot be rendered within GitHub's
  // comment limit even with every finding dropped, nor with only its single
  // most-urgent finding kept, rather than reporting a false success below.
  const { body: desiredBody, omittedCounts } = renderBoundedFindingsCommentBody({
    gate: options.gate,
    headSha: options.headSha,
    findings,
  });
  const login = await resolveAuthenticatedLogin({ env, ghCommand });
  const comments = await listIssueComments({ repo: options.repo, pr: options.pr }, { env, ghCommand });
  const existing = findMarkedComment(comments, marker, { author: login });
  const base = {
    ok: true,
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    findingsCount: findings.length,
    // Only present when the render degraded, so an unbounded round's result
    // shape is unchanged.
    ...(omittedCounts.length > 0
      ? { omittedFindingsCount: omittedCounts.reduce((sum, { count }) => sum + count!, 0) } // cast: each omitted entry holds a count.
      : {}),
  };
  if (existing) {
    if (typeof existing.body === "string" && existing.body === desiredBody) {
      return {
        ...base,
        action: "noop",
        commentId: Number.isInteger(existing.id) ? existing.id : null,
        commentUrl: typeof existing.html_url === "string" ? existing.html_url : null,
      };
    }
    const updated = await updateComment({ repo: options.repo, commentId: existing.id, body: desiredBody }, { env, ghCommand });
    return { ...base, action: "updated", ...updated };
  }
  const created = await createComment({ repo: options.repo, pr: options.pr, body: desiredBody }, { env, ghCommand });
  return { ...base, action: "created", ...created };
}

async function main() {
  let options: PostOptions;
  try {
    options = parsePostGateFindingsCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  // Reject a bad --jq or --fields before the first gh call, so a late output error cannot trigger a duplicate retry.
  const outputError = preflightJqFilter(options.jq) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  try {
    const result = await postGateFindings(options);
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main();
}
