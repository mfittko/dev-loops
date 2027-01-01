/**
 * The decision of `pr create`. `planPrCreate` gets the arguments and the facts that the command has read so
 * far, and returns the next read or write, the refusal, or the exit code. It reads and writes nothing.
 */
import { parseArgs } from "node:util";
import {
  detectClosingKeyword,
  extractClosingIssueNumber,
  extractIssueFromBranchSlug,
  resolveClosingRefMismatch,
} from "@dev-loops/core/github/closing-ref-guard";
import { extractLoneRefsIssue, extractSliceRef } from "@dev-loops/core/github/issue-references";
import { validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/pr-body-spec";
import { buildParseError } from "../_core-helpers.mts";
import { booleanFlagValue, parseIssueNumber } from "../_cli-primitives.mts";
import { validateSpikeExplorationSections } from "../refine/_spike-file-validator.mts";
import { waiverLineChangeRefusal } from "../loop/adr-waiver-markers.mts";
import type { BoardResult } from "../lib/enqueue-board-item.mts";
import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY } from "./_ready-recoveries.mts";
import { SPIKE_PR_MARKER, hasSpikePrMarker } from "./_spike-pr-marker.mts";
import { SECOND_MODEL_LABEL } from "./_second-model-review.mts";

export const BASE_FETCH_FAILED_BEFORE_PR = "base_fetch_failed_before_pr";
export const HEAD_UNRESOLVABLE = "head_unresolvable";
// Consumed by the wrapper, never forwarded to gh (which rejects unknown flags).
const WRAPPER_OPTIONS = ["lightweight", "allow-cross-issue", "allow-empty-body", "issue", "spike-file", "allow-replacement-pr"];
const PR_URL_NUMBER_PATTERN = /\/pull\/(\d+)(?:\D|$)/u;
const DEFAULT_ASSIGNEE = "@me";

// The option table of the command: the `gh pr create` flags, the wrapper's own, and those refused with their own reason.
const OPTIONS: Record<string, { type: "string" | "boolean"; short?: string }> = {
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
  draft: { type: "boolean", short: "d" }, "no-maintainer-edit": { type: "boolean" }, "dry-run": { type: "boolean" },
  issue: { type: "string" }, "spike-file": { type: "string" }, "allow-replacement-pr": { type: "string" },
  lightweight: { type: "boolean" }, "allow-cross-issue": { type: "boolean" }, "allow-empty-body": { type: "boolean" },
  ready: { type: "boolean" }, help: { type: "boolean", short: "h" },
};
const REFUSED_BY_OWN_RULE = ["ready", "recover", "editor", "web", "template"];
type ParseError = ReturnType<typeof buildParseError>;

// Every flag decision reads this parse, so the value of a string option never counts as a flag.
function parseOptions(args: readonly string[]) {
  // `!`: `tokens: true` returns them.
  return parseArgs({ args: [...args], options: OPTIONS, strict: false, allowPositionals: true, tokens: true }).tokens!;
}
const flagTokens = (args: readonly string[]) => parseOptions(args).filter((token) => token.kind === "option");
// A bare --help or -h; `--help=true` and a bundled -h are refused as unsupported.
export const asksForHelp = (args: readonly string[]) => flagTokens(args).some((token) => token.name === "help" && ["--help", "-h"].includes(args[token.index]));

// An option without its value would take an appended default, --draft included, as that value.
function assertStringValues(args: readonly string[], parseError: ParseError) {
  for (const token of flagTokens(args)) {
    if (OPTIONS[token.name]?.type !== "string" || token.value !== undefined || REFUSED_BY_OWN_RULE.includes(token.name)) continue;
    throw parseError(`${token.rawName} requires a value`);
  }
}

// pflag-style scan of forwarded `gh pr create` flags, including effective
// repo/head/base/title/body values (last occurrence wins; space, `=`, attached
// and bundled short forms), only in flag position, so a flag VALUE that merely starts
// with `-b`/`-F` (for example `--title -bump`) is never read as the body. The inline
// `=` form MUST NOT bypass the body-derived guards, so both forms share this parse.
// `sourced` is true when gh sources the body itself (--fill*, --template, --editor, --web, -f, -T, -e, -w),
// so its marker lines cannot be checked here.
function scanPrFlags(args: string[]) {
  const found = { body: null as string | null, bodyFile: null as string | null, title: null as string | null, head: null as string | null, base: null as string | null, repo: null as string | null, sourced: false, alwaysRefused: false };
  for (const token of flagTokens(args)) {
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

// An option outside the table is refused here, before any GitHub call or write.
function assertSupportedOptions(argv: readonly string[], parseError: ParseError) {
  for (const token of parseOptions(argv)) {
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
  const next: Array<string | null> = [...args];
  for (const token of flagTokens(args)) {
    if (token.name !== "body-file") continue;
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

export function buildCreatePrArgs(argv: readonly string[], { baseDefault = null, usage = "" }: { baseDefault?: string | null; usage?: string } = {}) {
  const parseError = buildParseError(usage);
  const args = [...argv];
  if (asksForHelp(args)) {
    return {
      help: true,
      ghArgs: null,
    };
  }
  const flags = flagTokens(args);
  if (flags.some((token) => token.name === "ready")) {
    throw parseError("create-pr rejects --ready; open the PR as draft first, then run `scripts/github/ready-for-review.mjs` after the draft gate is satisfied");
  }
  assertStringValues(args, parseError);
  // Only the long form counts: `-d` still gets `--draft` appended.
  const lastDraft = flags.filter((token) => token.rawName === "--draft").at(-1);
  const lastDraftSuppliesDraft = lastDraft !== undefined && booleanFlagValue(lastDraft.value);
  const hasAssignee = flags.some((token) => token.name === "assignee");
  // Inject the resolved base default only when the caller gave no explicit
  // `--base`/`-B` — an explicit base always wins and is forwarded unchanged, so
  // exactly one `--base` ever reaches gh. A null/empty baseDefault injects nothing.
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

export type LinkedPr = { hasOpenLinkedPr?: boolean; prNumber?: number | null; prUrl?: string | null; error?: string };

// FACADE-LINKED-PR-SINGLE-ARTIFACT: refuse opening a PR whose closing
// keyword/`--issue` names an issue with an already-open same-repo linked PR
// (no issue may accrue a second, shadowing PR). `--allow-replacement-pr
// <prior>` records a deliberate replacement (must match the detected open
// linked-PR number). Issue-less lightweight PRs carry no closing keyword and
// are exempt. FAILS CLOSED on ambiguity (missing `--repo` or GitHub API
// unavailable) rather than silently risking a duplicate.
// `need` asks for the linked-PR read; a non-null `refusal` refuses; `replaced` is the prior PR of an honored override.
export function linkedPrGuard({ repo, issue, allowReplacementPr, body = null, linked }: { repo: string | null; issue: number; allowReplacementPr: number | null; body?: string | null; linked?: LinkedPr }): { need?: "linked"; refusal: string | null; replaced?: number } {
  // A slice PR names its issue on a slice line, so sibling slice PRs are expected.
  // A requested replacement is never swallowed by the skip.
  const slice = extractSliceRef(body);
  if (allowReplacementPr === null && slice?.issue === issue) return { refusal: null };
  // An empty/whitespace repo slug is missing: it would otherwise be misreported as "API unavailable".
  if (repo === null || repo.trim() === "") {
    return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: cannot verify whether issue #${issue} already has an open linked PR because --repo owner/name was not provided — refusing on ambiguity (fail closed). Pass --repo owner/name to enable the same-repo duplicate-linked-PR check.` };
  }
  if (linked === undefined) return { need: "linked", refusal: null };
  if (linked.error !== undefined) {
    return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: could not verify whether issue #${issue} already has an open linked PR because the GitHub API was unavailable (${linked.error}) — refusing on ambiguity (fail closed).` };
  }
  if (!linked.hasOpenLinkedPr) return { refusal: null };
  if (allowReplacementPr !== null && Number(allowReplacementPr) === Number(linked.prNumber)) {
    return { refusal: null, replaced: allowReplacementPr };
  }
  return { refusal: `FACADE-LINKED-PR-SINGLE-ARTIFACT: issue #${issue} already has an open linked PR #${linked.prNumber} (${linked.prUrl}) — refusing to open a duplicate. Pass --allow-replacement-pr ${linked.prNumber} to record a deliberate replacement.` };
}

/** The fields of the open PR list that the read-back asks for. */
export interface ListedPr {
  number?: number;
  url?: string;
  baseRefName?: string;
  headRepositoryOwner?: { login?: string };
  isCrossRepository?: boolean;
}

/**
 * What the command has read and written. An absent field was not asked for yet. A failed read is an `error` in its
 * fact, a non-zero `changelog` code, a false `literalBase`, a `listed` without `prs` or an empty `spikeFindings`.
 * Every other failed read throws in the command.
 */
export interface Facts {
  argv: string[];
  usage: string;
  spikeFindings?: string;
  configuredBase?: string;
  body?: string | null;
  currentBranch?: string | null;
  review?: { ok: boolean; code?: string; detail?: string };
  literalBase?: boolean;
  fetch?: { error?: { message: string; recovery?: string } };
  baseResolves?: boolean;
  headRef?: string | null;
  comments?: { outcome: string; reasons?: string[] };
  atHead?: boolean;
  changelog?: { code: number; diagnostics: string[] };
  rendered?: { body?: string; error?: string };
  linked?: LinkedPr;
  labels?: { names?: string[]; error?: string };
  created?: { code: number; stdout: string; stderr: string };
  listed?: { prs?: ListedPr[] };
  earlySurface?: unknown;
  board?: BoardResult;
}

export type Need = Exclude<keyof Facts, "argv" | "usage">;
type Input = {
  file?: string; argv?: string[]; allowEmptyBody?: boolean; inlineBody?: string | null; inlineBodyFile?: string | null;
  head?: string; base?: string; branch?: string; title?: string | null; repo?: string | null; issue?: number; body?: string | null;
  ghArgs?: string[]; captureStdout?: boolean; prNumber?: number | null;
};
/** The next step. `stdout` and `stderr` hold every line that the command prints up to this step. */
export type Step = { stdout: string[]; stderr: string[] } & (
  | ({ need: Need; done?: undefined; refusal?: undefined } & Input)
  | { done: number; need?: undefined; refusal?: undefined }
  | { refusal: Error; need?: undefined; done?: undefined }
);

export function planPrCreate(facts: Facts): Step {
  const out = { stdout: [] as string[], stderr: [] as string[] };
  try {
    return decide(facts, out);
  } catch (refusal) {
    return { ...out, refusal: refusal as Error };
  }
}

function decide(facts: Facts, out: { stdout: string[]; stderr: string[] }): Step {
  const { argv } = facts;
  const parseError = buildParseError(facts.usage);
  const need = (name: Need, input: Input = {}): Step => ({ ...out, need: name, ...input });
  // Each boolean flag: bare enables, `=false`/`=0` disables, last occurrence wins. --allow-cross-issue and
  // --allow-empty-body refuse a space-form value, which would BOTH leak the stray token to `gh` AND (bare
  // token present) wrongly enable the flag, a fail-open on the guard's own escape hatch.
  const flags = flagTokens(argv);
  const booleanFlags: Record<string, boolean> = {};
  for (const [name, refuseSpaceValue] of [["lightweight", false], ["allow-cross-issue", true], ["allow-empty-body", true]] as const) {
    const flag = `--${name}`;
    const bare = refuseSpaceValue ? flags.find((token) => token.name === name && token.value === undefined) : undefined;
    const next = bare === undefined ? undefined : argv[bare.index + 1];
    if (typeof next === "string" && !next.startsWith("-")) {
      throw parseError(`${flag} is a boolean flag: pass it bare (${flag}) or as ${flag}=false, never a space-separated value`);
    }
    const last = flags.filter((token) => token.name === name).at(-1);
    booleanFlags[name] = last !== undefined && booleanFlagValue(last.value);
  }
  const { lightweight, "allow-cross-issue": allowCrossIssue, "allow-empty-body": allowEmptyBody } = booleanFlags;
  // --issue <n> declares the tracker link this PR closes and makes the closing
  // reference (`Closes #n` / `Fixes #n`) a MUST. A present-but-valueless --issue
  // MUST refuse rather than silently skip enforcement.
  const issueFlag = flags.find((token) => token.name === "issue");
  const issue = issueFlag ? parseIssueNumber(issueFlag.value ?? "", parseError) : null;
  // --allow-replacement-pr <prior> records a deliberate replacement of an existing
  // open linked PR. A present-but-valueless flag MUST refuse, like --issue.
  const replacementFlag = flags.find((token) => token.name === "allow-replacement-pr");
  const allowReplacementRaw = replacementFlag?.value ?? null;
  if (replacementFlag && (allowReplacementRaw === null || allowReplacementRaw.trim() === "")) {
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
  assertStringValues(argv, parseError);
  const spikeFlag = flags.find((token) => token.name === "spike-file");
  const spikeFile = spikeFlag?.value ?? null;
  if (spikeFlag) {
    if (facts.spikeFindings === undefined) return need("spikeFindings", { file: spikeFile ?? "" });
    if (!validateSpikeExplorationSections(facts.spikeFindings).ok) {
      throw parseError("--spike-file requires a readable spike findings file with non-empty Question, Approach and Findings sections");
    }
  }
  assertSupportedOptions(argv, parseError);
  // Strip the wrapper's own options, each with its value in the space form.
  const stripped = new Set(flags
    .filter((token) => WRAPPER_OPTIONS.includes(token.name))
    .flatMap((token) => (token.inlineValue === false ? [token.index, token.index + 1] : [token.index])));
  const forwardedArgv = argv.filter((_, index) => !stripped.has(index));
  const sources = scanPrFlags(forwardedArgv);
  const hasBase = sources.base !== null;
  // Read with --base too: the settings load refuses a broken file before the create.
  if (facts.configuredBase === undefined) return need("configuredBase");
  const baseDefault = hasBase ? null : facts.configuredBase;
  const createArgs = (args: readonly string[]) => buildCreatePrArgs(args, { baseDefault, usage: facts.usage }).ghArgs!; // `!`: null only for --help, which never gets here.
  let ghArgs: string[] = createArgs(forwardedArgv);
  if (sources.body !== null && sources.bodyFile !== null) {
    throw parseError("--body and --body-file are mutually exclusive; pass only one");
  }
  if (facts.body === undefined) return need("body", { inlineBody: sources.body, inlineBodyFile: sources.bodyFile, allowEmptyBody });
  let body = facts.body;
  if (flagTokens(forwardedArgv).some((token) => token.name === "recover")) {
    throw parseError("ADR-TRIPWIRE-STANDING-WAIVER: --recover loads a saved body that this wrapper cannot check, even with --body or --body-file; remove --recover");
  }
  if (sources.alwaysRefused || (body === null && sources.sourced)) {
    throw parseError("ADR-TRIPWIRE-STANDING-WAIVER: --fill/--fill-verbose/--fill-first/--template/--recover/--editor/--web source the body outside this wrapper, so a waiver line cannot be ruled out; remove the flag and pass --body or --body-file instead");
  }
  // `!`: a --body-file resolves to text or refuses.
  if (sources.bodyFile !== null) ghArgs = createArgs(inlineBodyFile(forwardedArgv, body!));
  // No body source: pass an explicit empty body so gh never prompts for one.
  if (body === null) ghArgs = [...ghArgs, "--body", ""];
  // The marker belongs to --spike-file PRs only: a body that carries it otherwise could never be readied or merged.
  if (spikeFile === null && hasSpikePrMarker(body)) {
    throw parseError("the body carries the spike no-merge marker line; it is stamped only by --spike-file (ADR 0293)");
  }
  // The last --body wins, so the marker survives every body source.
  const stamped = (text: string | null) => (spikeFile !== null && !hasSpikePrMarker(text) ? `${text ?? ""}\n\n${SPIKE_PR_MARKER}\n` : null);
  const first = stamped(body);
  if (first !== null) ghArgs = [...ghArgs, "--body", first];
  // ADR-TRIPWIRE-STANDING-WAIVER: a new PR starts with no waiver line.
  const waiverRefusal = waiverLineChangeRefusal({ currentBody: "", nextBody: body ?? "", action: "create" });
  if (waiverRefusal) throw parseError(waiverRefusal);
  // With --issue <n> the issue link is a MUST (a closing keyword or a lone `Refs #<n> [slice: <id>]`
  // line). A warning is invisible under --jq, so a missing or mismatched reference is refused.
  if (issue !== null) {
    const closingNumber = extractClosingIssueNumber(body) ?? extractLoneRefsIssue(body ?? "");
    if (closingNumber === null) {
      throw parseError(`--issue ${issue} requires a closing reference (Closes #${issue}, Fixes #${issue} or Refs #${issue} [slice: <id>]) in --body/--body-file, but none was found — a closing keyword is what makes GitHub auto-close the linked issue on merge`);
    }
    if (closingNumber !== issue) {
      throw parseError(`--issue ${issue} requires the closing reference to match, but the body closes or refs #${closingNumber} — refusing a mismatched closing reference`);
    }
    // The first reference matches, but GitHub closes EVERY reference — refuse a later disagreeing one too.
    // --allow-cross-issue waives only the branch-derived guard, never an explicit --issue.
    const extraRefusal = resolveClosingRefMismatch({ body, expectedIssue: issue, allowCrossIssue: false });
    if (extraRefusal) throw parseError(extraRefusal);
  } else {
    // No explicit --issue: derive the expected issue from the PR's head branch slug — `--head`,
    // else (like gh) the current branch. --allow-cross-issue and an issue-less branch pass.
    if (!sources.head && facts.currentBranch === undefined) return need("currentBranch");
    const refusal = resolveClosingRefMismatch({ body, expectedIssue: extractIssueFromBranchSlug(sources.head || facts.currentBranch), allowCrossIssue });
    if (refusal) throw parseError(refusal);
  }
  const headBranch = sources.head?.trim().replace(/^[^:]*:/u, "");
  const baseForDiff = hasBase ? sources.base : baseDefault;
  const bareBase = typeof baseForDiff === "string" ? baseForDiff.trim().replace(/^origin\//u, "") : "";
  const hasDiffBase = typeof baseForDiff === "string" && baseForDiff.trim().length > 0;
  // PRE-PR-BEFORE-FIRST-PUSH guard: every create (lightweight included) needs a pre-PR review record for the
  // branch head named by --head (an `owner:` prefix is stripped), else the current HEAD. The head is the
  // local ref, or origin/<head> when only that exists; a local/remote divergence is refused. Plan-doc
  // promotion (a diff of only docs/phases/**/*.md) is exempt; skills/** prose needs a record.
  if (facts.review === undefined) return need("review", { head: headBranch || undefined, base: bareBase || undefined });
  if (!facts.review.ok) {
    throw Object.assign(parseError(`${facts.review.code}: ${facts.review.detail}`), { code: facts.review.code });
  }
  // LOCAL-COMMENT-DISCIPLINE preflight: warn before gh is invoked when the diff about to become the PR
  // adds a runtime comment the ready boundary would block. Only an unresolvable base skips it.
  let resolvedHead = "HEAD";
  // Create-time findings the ready flip re-checks (or CI owns) report as warnings, not refusals (ADR 4129).
  const warnings: string[] = [];
  const skipNotices: string[] = [];
  if (hasDiffBase) {
    if (facts.literalBase === undefined) return need("literalBase", { base: bareBase });
    if (!facts.literalBase) throw parseError("--base requires a literal branch name (no options, refspecs or revision syntax)");
    if (facts.fetch === undefined) return need("fetch", { base: bareBase });
    if (facts.fetch.error) {
      const { message, recovery } = facts.fetch.error;
      throw Object.assign(parseError(`${BASE_FETCH_FAILED_BEFORE_PR}: cannot fetch origin ${bareBase}: ${message}`), { code: BASE_FETCH_FAILED_BEFORE_PR, recovery });
    }
    if (facts.baseResolves === undefined) return need("baseResolves", { base: bareBase });
    if (facts.baseResolves) {
      if (sources.head) {
        if (facts.headRef === undefined) return need("headRef", { branch: headBranch });
        if (facts.headRef === null) {
          throw Object.assign(
            parseError(`${HEAD_UNRESOLVABLE}: cannot resolve --head ${headBranch} locally or as origin/${headBranch}; run \`git fetch origin\` and retry`),
            { code: HEAD_UNRESOLVABLE },
          );
        }
        resolvedHead = facts.headRef;
      }
      if (facts.comments === undefined) return need("comments", { base: bareBase, head: resolvedHead });
      if (facts.comments.outcome === "block") {
        warnings.push(`comment discipline flagged before PR creation (LOCAL-COMMENT-DISCIPLINE): ${facts.comments.reasons!.join("; ")}. The ready flip refuses until fixed. Recovery: ${COMMENT_DISCIPLINE_RECOVERY}`);
      }
      if (facts.atHead === undefined) return need("atHead", { head: resolvedHead });
      if (facts.atHead) {
        if (facts.changelog === undefined) return need("changelog", { base: bareBase, title: sources.title });
        const { code, diagnostics } = facts.changelog;
        if (code !== 0) {
          warnings.push(`LIFECYCLE-CHANGELOG-COMPLETENESS: ${diagnostics.join("; ")}. CI (test:docs) stays the fail-closed check; fix the changelog note named above (see changes/README.md) before the ready flip`);
        }
        skipNotices.push(...diagnostics.filter((line) => line.startsWith("changelog completeness check skipped")));
      }
    }
  }
  // Issue-less lightweight: caller signals lightweight AND an explicit body source carries no closing
  // keyword. A null body is NOT classified issue-less: it may come from elsewhere and could carry a
  // closing keyword this wrapper never saw.
  const issueLess = lightweight && body !== null && !detectClosingKeyword(body);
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
    if (facts.rendered === undefined) return need("rendered", { repo, issue: linkedIssue, body });
    if (facts.rendered.error !== undefined) throw parseError(facts.rendered.error);
    const rendered = facts.rendered.body!;
    if (rendered !== body) {
      // The render adds issue-authored text: rerun the closing reference guard on the body that reaches gh.
      if (!sources.head && facts.currentBranch === undefined) return need("currentBranch");
      const renderedRefusal = resolveClosingRefMismatch({
        body: rendered,
        expectedIssue: issue !== null ? issue : extractIssueFromBranchSlug(sources.head || facts.currentBranch),
        allowCrossIssue: issue !== null ? false : allowCrossIssue,
      });
      if (renderedRefusal) throw parseError(renderedRefusal);
      body = rendered;
      // The last --body wins; a spike PR keeps its marker on the last line.
      ghArgs = [...ghArgs, "--body", stamped(body) ?? body];
    }
    // PR-description spec contract at CREATE time: the SAME shared validator as the ready boundary, so a
    // non-conformant body warns here with identical error codes and the ready flip refuses.
    const prBodySpec = validateTrackerBackedPrBodySpec({ body: body ?? "", closingIssues: [linkedIssue] });
    if (!prBodySpec.ok) {
      warnings.push(`tracker-backed PR body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e) => e.code).join(", ")}); the ready flip refuses until the body independently carries Objective, In scope, Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #${linkedIssue}/Fixes #${linkedIssue} reference (or a Refs #${linkedIssue} [slice: <id>] line). Recovery: ${PR_BODY_SPEC_RECOVERY}`);
    }
  }
  if (closingIssue !== null) {
    const guard = linkedPrGuard({ repo: sources.repo, issue: closingIssue, allowReplacementPr, body, linked: facts.linked });
    if (guard.need) return need(guard.need, { repo: sources.repo, issue: closingIssue });
    if (guard.refusal) throw parseError(guard.refusal);
    if (guard.replaced) {
      out.stderr.push(`[create-pr] FACADE-LINKED-PR-SINGLE-ARTIFACT: opening replacement PR, replacing linked PR #${guard.replaced} for issue #${closingIssue}.`);
    }
  }
  // The operator's second-model request on the issue carries to its new PR (ADR 4177).
  if (issue !== null) {
    if (facts.labels === undefined) return need("labels", { repo: sources.repo, issue });
    if (facts.labels.error !== undefined) warnings.push(`could not read the labels of issue ${issue} (${facts.labels.error}); creating the PR without ${SECOND_MODEL_LABEL}. Only the operator adds that label.`);
    else if (facts.labels.names!.includes(SECOND_MODEL_LABEL)) ghArgs = [...ghArgs, "--label", SECOND_MODEL_LABEL];
  }
  // Emit the skip notice only after every later wrapper check passed, so a refusal keeps stderr JSON-only.
  out.stderr.push(...skipNotices.map((line) => `[create-pr] ${line}`), ...warnings.map((line) => `[create-pr] warning: ${line}`));
  // The write. `captureStdout` keeps the PR number for the board step.
  if (facts.created === undefined) return need("created", { ghArgs, captureStdout: issueLess });
  let { code, stdout } = facts.created;
  // GitHub can land the create and still return "Something went wrong": read the open PRs for the head once
  // before reporting a failure, so the caller never blind-retries into a duplicate PR.
  if (code !== 0 && facts.created.stderr.includes("Something went wrong")) {
    if (!headBranch && facts.currentBranch === undefined) return need("currentBranch");
    const branch = headBranch || facts.currentBranch;
    // `gh pr list --head` ignores the owner: keep only PRs from the expected head owner (same-repo when no prefix).
    const headOwner = sources.head?.includes(":") ? sources.head.trim().split(":")[0] : "";
    let found: ListedPr[] = [];
    let cause = branch ? "" : "the head branch could not be derived";
    if (branch) {
      if (facts.listed === undefined) return need("listed", { repo: sources.repo, branch });
      if (!facts.listed.prs) cause = "the open PR list could not be read";
      else {
        found = facts.listed.prs.filter((pr) => (!bareBase || pr.baseRefName === bareBase)
          && (headOwner ? pr.headRepositoryOwner?.login === headOwner : pr.isCrossRepository === false));
        if (found.length !== 1) cause = found.length === 0 ? "no open PR was found" : `found ${found.length} open PRs`;
      }
    }
    if (!cause && typeof found[0].url === "string") {
      out.stderr.push(`[create-pr] read-back: gh reported an error, but PR #${found[0].number} exists for ${branch}; treating the create as landed.`);
      stdout = found[0].url;
      out.stdout.push(stdout);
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
  if (code === 0 && hasDiffBase) {
    if (facts.earlySurface === undefined) return need("earlySurface", { base: bareBase, head: resolvedHead, body: body ?? "" });
    out.stdout.push(JSON.stringify(facts.earlySurface));
  }
  // The board step: only a lightweight PR without its own issue moves to the board.
  if (lightweight && code === 0 && (issueLess || body === null)) {
    if (issueLess && facts.board === undefined) {
      const match = PR_URL_NUMBER_PATTERN.exec(stdout ?? "");
      return need("board", { repo: sources.repo, prNumber: match ? Number(match[1]) : null });
    }
    const board = issueLess ? facts.board! : { enqueued: false as const, reason: "body-not-provided" };
    if (!board.enqueued) out.stderr.push(`[create-pr] Board note: PR not enqueued (${board.reason}).`);
    out.stdout.push(JSON.stringify({ board }));
  }
  return { ...out, done: code };
}
