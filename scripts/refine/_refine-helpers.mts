#!/usr/bin/env node
import { readFile } from "node:fs/promises";

import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { viewIssue } from "@dev-loops/core/github/issue-ops";
import { createGitHubClient, listSubIssues } from "@dev-loops/core/github/rest-reads";
import { extractSection } from "@dev-loops/core/loop/markdown-sections";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, type OutputOptions } from "../lib/jq-output.mts";

// Only "Child of #" is line-anchored, because it misfires on ordinary prose; other casings match only as a standalone ref line. The other labels state parentage anywhere on a line.
// The prefix allows blockquote, heading, bullet (with task box), numbered item and table cell markers.
const LINE_PREFIX = String.raw`^[ \t]*(?:>[ \t>]*)?(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d+[.)][ \t]+|\|(?:[^|\n]*\|)*[ \t]*)?(?:\*\*)?`;
const linkageRe = (label: string) => new RegExp(`${LINE_PREFIX}${label}.*$`, "mu");
const wholeLineRe = (label: string) => new RegExp(`^.*${label}.*$`, "imu");

export const FORBIDDEN_PROSE_PATTERNS = [
  {
    re: linkageRe(String.raw`(?:Child of #|[Cc][Hh][Ii][Ll][Dd] [Oo][Ff] #(?=\d+(?:\*\*)?[ \t.|]*$))`),
    hint: "Link the parent through the GitHub sub-issue API and remove the line.",
  },
  {
    re: wholeLineRe(String.raw`Parent:(?:\*\*)?[ \t]*#`),
    hint: "Link the parent through the GitHub sub-issue API and remove the line.",
  },
  {
    re: wholeLineRe(String.raw`Depends on:(?:\*\*)?[ \t]*#`),
    hint: "Express order through sub-issue tree order and remove the line.",
  },
  {
    re: wholeLineRe("sub-issue of #"),
    hint: "Link the parent through the GitHub sub-issue API and remove the line.",
  },
];

export const DEFAULT_USAGE_SUFFIX = `
Output:
  Default output is human-readable text.
  Add --json for machine-readable JSON.

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the verdict is always in the
payload, never the exit code — a parsed --json run always exits 0 unless
--jq/--silent explicitly turns the verdict into the exit code.)`.trim();

/** The options every refine command has. */
export const REFINE_OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, json: { type: "boolean", inline: "ignore" } };

export interface RefineOptions extends OutputOptions {
  json?: boolean;
}

/** `input` is set unless `help` is. */
export interface CheckerOptions extends RefineOptions {
  input: string;
}

export interface TreeIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  parentNumber: number | null;
  children: number[];
}

export interface TreeEdge {
  parent: number;
  child: number;
}

export interface Tree {
  mode: "online" | "offline";
  repo: string | null;
  rootIssueNumber: number;
  issues: TreeIssue[];
  byNumber: Map<number, TreeIssue>;
  edges: TreeEdge[];
}

export interface CheckError {
  code: string;
  issue?: number;
  message: string;
  parent?: number;
}

export interface CheckResult {
  checker: string;
  ok: boolean;
  errors: CheckError[];
}

export function parseCheckerCliArgs(argv: string[], usage: string, checkerName: string): CheckerOptions {
  const parseError = buildParseError(usage);
  const options = parseCommandArgs<CheckerOptions>(argv, { ...REFINE_OPTIONS, input: { type: "string" } }, parseError, { positionalLabel: null });
  if (!options.help && !options.input?.trim()) {
    throw parseError(`${checkerName} requires --input <path>`);
  }
  return options;
}

// The tree input is unchecked JSON; every field is checked below.
type RawTree = Record<string, any>;

const plainError = (message: string) => new Error(message);

export function normalizeTreePayload(payload: RawTree): Tree {
  if (!payload || typeof payload !== "object") {
    throw new Error("Refinement tree input must be a JSON object");
  }
  const rootIssueNumber = parsePositiveInteger(
    payload.rootIssueNumber ?? payload.root,
    "root issue number",
    plainError,
  );
  if (!Array.isArray(payload.issues) || payload.issues.length === 0) {
    throw new Error("Refinement tree input requires a non-empty issues array");
  }

  const issues: TreeIssue[] = [];
  const byNumber = new Map<number, TreeIssue>();
  for (const rawIssue of payload.issues as RawTree[]) {
    if (!rawIssue || typeof rawIssue !== "object") {
      throw new Error("Each issue entry must be an object");
    }
    const number = parsePositiveInteger(rawIssue.number, "issue number", plainError);
    const title = typeof rawIssue.title === "string" ? rawIssue.title : "";
    const body = typeof rawIssue.body === "string" ? rawIssue.body : "";
    const state = typeof rawIssue.state === "string" ? rawIssue.state : "open";

    let parentNumber: number | null = null;
    if (rawIssue.parentNumber !== undefined && rawIssue.parentNumber !== null) {
      parentNumber = parsePositiveInteger(rawIssue.parentNumber, "parent issue number", plainError);
    }

    const children: number[] = Array.isArray(rawIssue.children)
      ? rawIssue.children.map((child: string) => parsePositiveInteger(child, "child issue number", plainError))
      : [];

    if (byNumber.has(number)) {
      throw new Error(`Duplicate issue number in tree input: ${number}`);
    }
    const issue = { number, title, body, state, parentNumber, children };
    byNumber.set(number, issue);
    issues.push(issue);
  }

  const edges: TreeEdge[] = [];
  for (const issue of issues) {
    for (const child of issue.children) {
      edges.push({ parent: issue.number, child });
    }
  }

  return {
    mode: payload.mode === "online" ? "online" : "offline",
    repo: typeof payload.repo === "string" ? payload.repo : null,
    rootIssueNumber,
    issues,
    byNumber,
    edges,
  };
}

export async function loadTreeFromInput(inputPath: string): Promise<Tree> {
  const raw = await readFile(inputPath, "utf8");
  return normalizeTreePayload(parseJsonText(raw));
}

export async function loadTreeOnline({ issue, repo, cwd = process.cwd(), env = process.env }: { issue: number; repo?: string; cwd?: string; env?: NodeJS.ProcessEnv }): Promise<Tree> {
  const resolvedRepo = typeof repo === "string" && repo.trim().length > 0
    ? repo.trim()
    : detectRepoSlug(cwd);
  if (!resolvedRepo) {
    throw new Error("Unable to detect repository slug. Pass --repo <owner/name>.");
  }
  const parsed = parseRepoSlug(resolvedRepo, { errorMessage: "--repo must match <owner/name>" });
  const { owner, name } = parsed;

  const client = await createGitHubClient({ env });
  const byNumber = new Map<number, TreeIssue>();
  const edges: TreeEdge[] = [];
  const queuedNumbers = new Set([issue]);
  const queue: { number: number; parentNumber: number | null }[] = [{ number: issue, parentNumber: null }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (!Number.isInteger(current.number) || current.number <= 0) {
      continue;
    }

    const { issue: issuePayload } = await viewIssue({ repo: `${owner}/${name}`, issue: current.number, fields: "number,title,body,state" }, { env, client }) as { issue: Record<string, any> };

    const number = issuePayload?.number;
    if (!Number.isInteger(number) || number <= 0) {
      throw new Error(`Invalid issue payload for #${current.number}`);
    }

    const existing = byNumber.get(number);
    if (!existing) {
      byNumber.set(number, {
        number,
        title: typeof issuePayload.title === "string" ? issuePayload.title : "",
        body: typeof issuePayload.body === "string" ? issuePayload.body : "",
        // GraphQL answers OPEN and CLOSED; the offline tree input uses lower case.
        state: typeof issuePayload.state === "string" ? issuePayload.state.toLowerCase() : "open",
        parentNumber: current.parentNumber,
        children: [],
      });
    } else if (existing.parentNumber === null && current.parentNumber !== null) {
      existing.parentNumber = current.parentNumber;
    }

    const subIssuesPayload = await listSubIssues(client, { owner, repo: name, issue: number });

    const currentIssue = byNumber.get(number)!;
    const children: number[] = [];
    if (Array.isArray(subIssuesPayload)) {
      for (const entry of subIssuesPayload) {
        if (!entry || typeof entry !== "object") {
          continue;
        }
        const childNumber = entry.number;
        if (!Number.isInteger(childNumber) || childNumber <= 0) {
          continue;
        }
        children.push(childNumber);
        edges.push({ parent: number, child: childNumber });
        if (!byNumber.has(childNumber) && !queuedNumbers.has(childNumber)) {
          queuedNumbers.add(childNumber);
          queue.push({ number: childNumber, parentNumber: number });
        }
      }
    } else {
      throw new Error(`Invalid sub-issues payload for #${number}: expected array`);
    }

    currentIssue.children = [...new Set(children)];
  }

  return {
    mode: "online",
    repo: resolvedRepo,
    rootIssueNumber: issue,
    issues: [...byNumber.values()],
    byNumber,
    edges,
  };
}

// Re-exported for checker/refiner scripts that import extractSection from here.
export { extractSection };

/**
 * Shared base-section checker for the phase-doc-format validators (plan + spike).
 * For each heading, reports its distinct missing_* code when the section is
 * absent or has an empty body. Pure; no side effects.
 *
 * @param {string} markdownText
 * @param {string} checker  checker name echoed back in the result
 * @param {Record<string,string>} sectionCodes  heading → missing_* code (key order = section order)
 * @returns {{ checker: string, ok: boolean, errors: { code: string, message: string }[] }}
 */
export function checkBaseSections(markdownText: string, checker: string, sectionCodes: Record<string, string>): CheckResult {
  const errors: CheckError[] = [];
  for (const [heading, code] of Object.entries(sectionCodes)) {
    if (!extractSection(markdownText, heading)) {
      errors.push({ code, message: `Missing or empty ## ${heading} section.` });
    }
  }
  return { checker, ok: errors.length === 0, errors };
}

export function normalizeScopeToken(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/gu, "")
    .replace(/^[:\-\s]+|[:\-\s]+$/gu, "")
    .replace(/\s+/gu, " ");
}

/** The human-readable text of a checker, or undefined for --json. */
function renderCheckerText(result: CheckResult, options: RefineOptions) {
  if (options.json) return undefined;
  const status = result.ok ? "PASS" : "FAIL";
  const lines = [`${result.checker}: ${status}`];
  if (result.errors.length === 0) {
    lines.push("  - No problems found.");
  } else {
    for (const error of result.errors) {
      const issuePart = Number.isInteger(error.issue) ? ` (#${error.issue})` : "";
      lines.push(`  - [${error.code}]${issuePart} ${error.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The shell values of a checker. The verdict is in the payload: a parsed run exits 0 even when
 * result.ok is false, unless --json with --jq and --silent turns the verdict into the exit code.
 */
export const CHECKER_SHELL = {
  render: renderCheckerText,
  exitCode: (_result: CheckResult, options: RefineOptions, code: number) => (code !== 1 || (options.json && options.jq !== undefined && options.silent) ? code : 0),
  formatError: formatCliError,
  strictPaths: false,
};

/** The shell values of an action command: the text form exits 1 when the result is not ok. */
export const ACTION_SHELL = {
  exitCode: (result: { ok: boolean }, options: RefineOptions, code: number) => (options.json ? code : result.ok ? 0 : 1),
  formatError: formatCliError,
  strictPaths: false,
};

// Re-exported for checker scripts
export { isDirectCliRun };
