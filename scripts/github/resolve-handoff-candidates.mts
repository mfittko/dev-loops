#!/usr/bin/env node
import { readFile as fsReadFile } from "node:fs/promises";
import path from "node:path";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber, runChild } from "../_cli-primitives.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import {
  loadDevLoopConfigStrict,
  resolveHumanHandoffConfig,
} from "@dev-loops/core/config";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: resolve-handoff-candidates.mjs --repo <owner/name> --pr <number> [--changed-files <a,b,c>] [--pr-author <login>]
Resolve an ordered, deduped list of human-handoff reviewer/assignee candidates
for a PR, from the sources configured under \`approval\` (#920).
This is the "offer" side: it surfaces candidates only — it never assigns anyone.

Sources (in priority order):
  assignees          Static configured list (approval.assignees).
  codeowners         .github/CODEOWNERS / CODEOWNERS / docs/CODEOWNERS matched
                     against the PR's changed paths (last-match-wins per
                     CODEOWNERS semantics). Team handles (@org/team) are
                     included, flagged with isTeam:true.
  recent-committers  git log authors on the PR's changed paths (recent commits),
                     by GitHub login where derivable from the commit email,
                     excluding the PR author and bots.

Which sources run is controlled by approval.candidatesFrom.
Disabled (default) => no-op: ok:true with an empty candidate list.

Required:
  --repo <owner/name>
  --pr <number>
Optional:
  --changed-files <csv>   Comma-separated changed paths. When omitted, derived
                          from \`gh pr view --json files\`.
  --pr-author <login>     PR author login (excluded from recent-committers).
                          When omitted, derived from \`gh pr view --json author\`.
Output (stdout, JSON):
  { "ok": true, "enabled": bool, "candidates": [{ "login", "source", "isTeam"?, "paths"? }],
    "changedFiles": [...], "sources": [...], "warnings": [...] }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (including disabled no-op and fail-soft per-source skips)
  1  Argument error, config load failure or a failed operation
  2  Wrong --jq or --fields selector`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

const RECENT_COMMITTERS_LIMIT = 50;
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
// Bot author handles to exclude from recent-committers.
const BOT_PATTERN = /\[bot\]$|^(?:dependabot|github-actions|copilot|renovate)$/i;

interface HandoffTarget {
  repo: string;
  pr: number;
  changedFiles?: string[];
  prAuthor?: string | null;
}

interface Candidate {
  login: string;
  source: string;
  isTeam?: boolean;
  paths?: string[];
}

interface Rule {
  pattern: string;
  owners: string[];
}

/** Starts `gh` and `git`. */
export type Run = (command: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface HandoffDeps {
  config?: Parameters<typeof resolveHumanHandoffConfig>[0];
  repoRoot?: string;
  ghCommand?: string;
  run?: Run;
  readFile?: (file: string, encoding: "utf8") => Promise<string>;
}

type ResolveOptions = OutputOptions & HandoffTarget;

type ResolveArgs = OutputOptions & { repo?: string; pr?: string; changedFiles?: string; prAuthor?: string };

export function parseResolveCandidatesCliArgs(argv: string[]): ResolveOptions {
  const args = parseCommandArgs<ResolveArgs>(argv, {
    ...COMMAND_OPTIONS,
    repo: { type: "string" },
    pr: { type: "string" },
    "changed-files": { type: "string" },
    "pr-author": { type: "string" },
  }, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options = { help: args.help === true, jq: args.jq, silent: args.silent === true, fields: args.fields };
  if (options.help) return { ...options, repo: "", pr: 0 };
  const { repo } = args;
  const pr = args.pr === undefined ? undefined : parsePrNumber(args.pr, parseError);
  const changedFiles = args.changedFiles?.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const prAuthor = args.prAuthor?.trim().replace(/^@/, "");
  if (repo === undefined || pr === undefined) {
    throw parseError("Resolving handoff candidates requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo, pr, changedFiles, prAuthor };
}

// ---------------------------------------------------------------------------
// CODEOWNERS — parse + match
// ---------------------------------------------------------------------------

/**
 * Parse CODEOWNERS content into ordered { pattern, owners } rules.
 * Comments (#...) and blank lines are skipped. Owners keep their leading `@`.
 * @param {string} content
 * @returns {{ pattern: string, owners: string[] }[]}
 */
export function parseCodeowners(content: string) {
  const rules: Rule[] = [];
  for (const rawLine of String(content).split("\n")) {
    // A `#` starts a comment only at line start (after leading whitespace) or
    // when preceded by whitespace; a mid-token `#` is part of the pattern/owner
    // (gitignore/CODEOWNERS semantics).
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (line === "") continue;
    const [pattern, ...owners] = line.split(/\s+/);
    if (!pattern) continue;
    rules.push({ pattern, owners: owners.filter((o) => o.length > 0) });
  }
  return rules;
}

/**
 * Match a CODEOWNERS pattern against a repo-relative path (gitignore-ish).
 * Leading `/` anchors to repo root; trailing `/` matches a directory subtree;
 * `*` matches within a path segment, `**` across segments; a bare pattern with
 * no slash matches the path's basename or any segment.
 * @param {string} pattern
 * @param {string} filePath
 * @returns {boolean}
 */
export function codeownersMatch(pattern: string, filePath: string) {
  const file = filePath.replace(/^\.?\//, "");
  let pat = pattern;
  if (pat.endsWith("/")) pat = pat.slice(0, -1);
  // Bare name (no slash, not anchored): match any path segment subtree.
  const anchored = pat.startsWith("/");
  if (anchored) pat = pat.slice(1);

  const toRegex = (p: string) => {
    let re = "";
    for (let i = 0; i < p.length; i += 1) {
      const c = p[i];
      if (c === "*") {
        if (p[i + 1] === "*") { re += ".*"; i += 1; }
        else re += "[^/]*";
      } else if ("\\^$.|?+()[]{}".includes(c)) {
        re += `\\${c}`;
      } else {
        re += c;
      }
    }
    return re;
  };

  // Bare-vs-anchored is decided on the NORMALIZED pattern: a trailing-only `/`
  // (e.g. `build/`) normalizes to a bare token with no leading/internal slash,
  // so it matches at any depth like gitignore. Only a leading or internal slash
  // anchors the match.
  if (!anchored && !pat.includes("/")) {
    // Bare token: match a full segment anywhere, plus its subtree.
    const seg = toRegex(pat);
    return new RegExp(`(?:^|/)${seg}(?:/|$)`).test(file);
  }

  const body = toRegex(pat);
  // Anchored (or contains slash): match from root, allow subtree under it.
  return new RegExp(`^${body}(?:/|$)`).test(file);
}

/**
 * Resolve CODEOWNERS owners for a set of changed paths. Last-match-wins per
 * CODEOWNERS semantics: the final matching rule for each path wins.
 * @returns owner login (no `@`) -> set of paths
 */
export function ownersForPaths(rules: Rule[], changedFiles: string[]) {
  const byOwner = new Map<string, Set<string>>();
  for (const file of changedFiles) {
    let winner: Rule | null = null;
    for (const rule of rules) {
      if (codeownersMatch(rule.pattern, file)) winner = rule;
    }
    if (!winner || winner.owners.length === 0) continue;
    for (const owner of winner.owners) {
      const login = owner.replace(/^@/, "");
      if (login === "") continue;
      byOwner.set(login, (byOwner.get(login) ?? new Set<string>()).add(file));
    }
  }
  return byOwner;
}

// ---------------------------------------------------------------------------
// Source resolvers (each fail-soft: returns candidates + a warning on error)
// ---------------------------------------------------------------------------

async function resolveCodeownersSource(changedFiles: string[], { repoRoot, readFile }: Required<Pick<HandoffDeps, "repoRoot" | "readFile">>) {
  const warnings: string[] = [];
  for (const rel of CODEOWNERS_PATHS) {
    let content;
    try {
      content = await readFile(path.join(repoRoot, rel), "utf8");
    } catch (error) {
      // ENOENT => genuinely absent at this location: try the next path quietly.
      // Any other error (EACCES / IO) is real: surface it rather than silently
      // claiming "no CODEOWNERS file found".
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      warnings.push(`codeowners: failed to read ${rel}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const rules = parseCodeowners(content);
    const byOwner = ownersForPaths(rules, changedFiles);
    return {
      candidates: [...byOwner.entries()].map(([login, paths]) => ({
        login,
        source: "codeowners",
        isTeam: login.includes("/"),
        paths: [...paths],
      })),
      warnings,
    };
  }
  // Fail-soft: no CODEOWNERS file anywhere -> no candidates, no abort. Keep any
  // non-ENOENT read warnings so a permissions/IO failure is not masked.
  return { candidates: [], warnings: [...warnings, "codeowners: no CODEOWNERS file found"] };
}

/**
 * Map a git author email to a GitHub login. `<login>@users.noreply.github.com`
 * (optionally `<id>+<login>@...`) carries the login directly; otherwise fall
 * back to the local-part of the email as a best-effort handle.
 */
export function loginFromCommitEmail(email: string) {
  const e = String(email).trim().toLowerCase();
  const noreply = e.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/);
  if (noreply) return noreply[1];
  const at = e.indexOf("@");
  return at > 0 ? e.slice(0, at) : null;
}

async function resolveRecentCommittersSource(changedFiles: string[], { repoRoot, prAuthor, run }: { repoRoot: string; prAuthor: string | null; run: Run }): Promise<{ candidates: Candidate[]; warnings: string[] }> {
  if (changedFiles.length === 0) {
    return { candidates: [], warnings: [] };
  }
  let stdout;
  try {
    const result = await run("git", [
      "-C", repoRoot,
      "log", `-n${RECENT_COMMITTERS_LIMIT}`, "--no-merges", "--pretty=format:%ae",
      "--", ...changedFiles,
    ], gitEnvNoDirOverrides());
    if (result.code !== 0) {
      return { candidates: [], warnings: [`recent-committers: git log exited ${result.code}`] };
    }
    stdout = result.stdout;
  } catch (error) {
    return { candidates: [], warnings: [`recent-committers: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const author = prAuthor ? prAuthor.toLowerCase() : null;
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const line of stdout.split("\n")) {
    const email = line.trim();
    if (email === "") continue;
    const login = loginFromCommitEmail(email);
    if (!login) continue;
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    if (BOT_PATTERN.test(login)) continue;
    if (author && key === author) continue;
    seen.add(key);
    candidates.push({ login, source: "recent-committers" });
  }
  return { candidates, warnings: [] };
}

// ---------------------------------------------------------------------------
// gh lookups for changed files / author (only when not supplied)
// ---------------------------------------------------------------------------

/** The parts of `gh pr view --json files,author` that are read here. */
interface PrFacts {
  files?: ({ path?: unknown } | null)[];
  author?: { login?: unknown } | null;
}

async function fetchPrFacts(repo: string, pr: number, { run, ghCommand }: { run: Run; ghCommand: string }) {
  const result = await run(ghCommand, [
    "pr", "view", String(pr), "--repo", repo, "--json", "files,author",
  ]);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `gh pr view exited ${result.code}`);
  }
  const payload: PrFacts | null = JSON.parse(result.stdout);
  const files = Array.isArray(payload?.files)
    ? payload.files.map((f) => (typeof f?.path === "string" ? f.path : "")).filter((p: string) => p.length > 0)
    : [];
  const author = typeof payload?.author?.login === "string" ? payload.author.login : null;
  return { files, author };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Resolve handoff candidates. Pure-ish: all IO is injected.
 */
export async function resolveHandoffCandidates(input: HandoffTarget, deps: HandoffDeps = {}) {
  const {
    config,
    repoRoot = process.cwd(),
    ghCommand = "gh",
    run = (cmd, args, env) => runChild(cmd, args, env),
    readFile = fsReadFile,
  } = deps;

  const handoff = resolveHumanHandoffConfig(config);
  const warnings: string[] = [];

  if (!handoff.enabled) {
    return {
      ok: true,
      enabled: false,
      candidates: [],
      changedFiles: input.changedFiles ?? [],
      sources: [],
      warnings: [],
    };
  }

  let changedFiles = input.changedFiles;
  let prAuthor = input.prAuthor ?? null;
  if (changedFiles === undefined || prAuthor === null) {
    try {
      const facts = await fetchPrFacts(input.repo, input.pr, { run, ghCommand });
      if (changedFiles === undefined) changedFiles = facts.files;
      if (prAuthor === null) prAuthor = facts.author;
    } catch (error) {
      warnings.push(`pr-facts: ${error instanceof Error ? error.message : String(error)}`);
      if (changedFiles === undefined) changedFiles = [];
    }
  }

  const ordered: Candidate[] = [];
  // 1. Static assignees — highest priority.
  for (const login of handoff.assignees) {
    ordered.push({ login: login.replace(/^@/, ""), source: "assignees", isTeam: login.includes("/") });
  }

  // 2/3. Other sources, in the CANONICAL priority order
  // (assignees > codeowners > recent-committers), regardless of the order they
  // appear in candidatesFrom. candidatesFrom only selects WHICH sources run,
  // not their relative rank.
  const enabledSources = new Set(handoff.candidatesFrom);
  if (enabledSources.has("codeowners")) {
    const result = await resolveCodeownersSource(changedFiles, { repoRoot, readFile });
    ordered.push(...result.candidates);
    warnings.push(...result.warnings);
  }
  if (enabledSources.has("recent-committers")) {
    const result = await resolveRecentCommittersSource(changedFiles, { repoRoot, prAuthor, run });
    ordered.push(...result.candidates);
    warnings.push(...result.warnings);
  }

  // Dedup by login (case-insensitive), first occurrence wins (preserves the
  // assignees > codeowners > recent-committers priority).
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  for (const c of ordered) {
    const key = c.login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(c);
  }

  return {
    ok: true,
    enabled: true,
    candidates,
    changedFiles,
    sources: handoff.candidatesFrom,
    warnings,
  };
}

type Seams = Pick<HandoffDeps, "config" | "repoRoot" | "run" | "readFile">;

async function operate(options: ResolveOptions, { cwd, repoRoot = cwd ?? process.cwd(), config, ghCommand, run, readFile }: CommandContext & Seams) {
  return resolveHandoffCandidates(
    { repo: options.repo, pr: options.pr, changedFiles: options.changedFiles, prAuthor: options.prAuthor ?? null },
    { config: config !== undefined ? config : (await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) })).config, repoRoot, ghCommand, run, readFile },
  );
}

const SHELL: CommandShell<ResolveOptions, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseResolveCandidatesCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
