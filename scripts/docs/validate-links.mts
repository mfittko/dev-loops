#!/usr/bin/env node
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, runCommandCli, type CommandIo, type CommandShell, type OutputOptions, type Sink } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

interface Candidate {
  repoRelativePath: string;
  absolutePath: string;
  parentDir: string;
  baseName: string;
  baseNameLower: string;
}

interface BrokenLink {
  sourcePath: string;
  line: number;
  rawTarget: string;
  resolvedPath: string;
  suggestion: string | null;
}

const DEFAULT_SCAN_PATHS = Object.freeze([
  "README.md",
  "AGENTS.md",
  "scripts/README.md",
  "extension/README.md",
  "docs",
  "skills",
  "agents",
  ".claude",
]);

const DEFAULT_SOURCE_EXCLUDES = Object.freeze([
  "docs/archive",
  // Generated Claude skills carry consumer-project `../../…` links that target the INSTALLED
  // repo (where the skill lives at a shallower depth), not this source tree, so they are broken
  // by design from here. The generated `.claude/agents/**` and `.claude/commands/**` wrappers ARE
  // scanned — their repo-doc links are depth-shifted to resolve, so broken ones fail CI.
  ".claude/skills",
]);

const DEFAULT_CANDIDATE_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "tmp",
  "coverage",
  "dist",
  "worktrees",
  "playwright-report",
  "test-results",
]);

const DEFAULT_IGNORE_FILE = ".linkcheckignore";
const LINK_PATTERN = /(?<!!)\[[^\]]*\]\(([^)\n]+)\)/g;

const USAGE = `Usage: validate-links.mjs [--root <path>]

Validate repo-owned markdown relative links.

Options:
  --root <path>   Override the repo root to scan (defaults to this repository)
  --help, -h      Show this help text`.trim();

function resolveDefaultRepoRoot() {
  return fileURLToPath(new URL("../../", import.meta.url));
}

interface Args extends OutputOptions {
  repoRoot: string;
}

const OPTIONS: Record<string, OptionSpec> = { help: COMMAND_OPTIONS.help, root: { type: "string" } };

function parseCliArgs(argv: string[]): Args {
  const { help, root } = parseCommandArgs<{ help?: boolean; root?: string }>(argv, OPTIONS, null);
  return { help, repoRoot: root ? path.resolve(root) : resolveDefaultRepoRoot() };
}

function toPosixPath(value: string) {
  return value.split(path.sep).join("/");
}

function normalizeRepoRelative(relativePath: string) {
  const normalized = path.normalize(relativePath);
  return toPosixPath(normalized).replace(/^\.\//, "");
}

function shouldSkipSource(repoRelativePath: string) {
  return DEFAULT_SOURCE_EXCLUDES.some((prefix) => {
    return repoRelativePath === prefix || repoRelativePath.startsWith(`${prefix}/`);
  });
}

async function readPathKind(targetPath: string) {
  try {
    const entry = await stat(targetPath);
    if (entry.isDirectory()) {
      return "directory";
    }
    if (entry.isFile()) {
      return "file";
    }
    return null;
  } catch {
    return null;
  }
}

async function pathExists(targetPath: string) {
  return (await readPathKind(targetPath)) !== null;
}

function normalizeLinkTarget(rawTarget: string) {
  let normalized = rawTarget.trim();

  if (normalized.startsWith("<") && normalized.endsWith(">")) {
    normalized = normalized.slice(1, -1).trim();
  }

  const titleMatch = normalized.match(/^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/);
  if (titleMatch) {
    normalized = titleMatch[1]!;
  }

  return normalized;
}

function stripFragment(rawTarget: string) {
  const hashIndex = rawTarget.indexOf("#");
  return hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
}

function shouldIgnoreRawTarget(rawTarget: string) {
  if (rawTarget.length === 0) {
    return true;
  }

  if (rawTarget.startsWith("#") || rawTarget.startsWith("/") || rawTarget.startsWith("//")) {
    return true;
  }

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTarget)) {
    return true;
  }

  return false;
}

// Shared fence-aware line walk: yields the 1-based line number and raw
// (untrimmed) text of every line that is not a fenced code block delimiter
// and not inside a fenced code block. Link parsing (`iterateMarkdownLinkMatches`
// below, used by the broken-link checker and the docs-reference contract
// test's anchor extractor) and the contract test's heading-id extraction both
// build on this single walk so the fence-tracking logic exists exactly once.
export function* iterNonFencedLines(content: string) {
  const lines = content.split(/\r?\n/);
  let activeFence: { marker: string; length: number } | null = null;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trimStart();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);

    if (fenceMatch) {
      const fenceToken = fenceMatch[1]!;
      const fenceInfo = { marker: fenceToken[0]!, length: fenceToken.length };

      if (!activeFence) {
        activeFence = fenceInfo;
        continue;
      }

      if (activeFence.marker === fenceInfo.marker && fenceInfo.length >= activeFence.length) {
        activeFence = null;
      }
      continue;
    }

    if (activeFence) {
      continue;
    }

    yield { line: index + 1, text: line };
  }
}

function* iterateMarkdownLinkMatches(content: string) {
  for (const { line, text } of iterNonFencedLines(content)) {
    for (const match of text.matchAll(LINK_PATTERN)) {
      yield { line, rawTarget: normalizeLinkTarget(match[1] ?? "") };
    }
  }
}

export function extractRelativeMarkdownLinks(content: string) {
  const links: { line: number; rawTarget: string }[] = [];

  for (const { line, rawTarget } of iterateMarkdownLinkMatches(content)) {
    if (shouldIgnoreRawTarget(rawTarget)) {
      continue;
    }

    links.push({ line, rawTarget });
  }

  return links;
}

// Extracts every markdown link whose target carries a `#fragment` — a
// same-doc anchor (`(#section)`) or a cross-file anchor
// (`(other.md#section)`) — for the docs-reference contract test's dangling-
// anchor check. Deliberately keeps fragment-only targets that
// `extractRelativeMarkdownLinks`/`shouldIgnoreRawTarget` drop (those exist to
// check FILE targets, not anchors) and skips external/protocol targets
// (`https:`, `mailto:`, ...), which no offline check can resolve.
export function extractAnchorLinks(content: string) {
  const links: { line: number; pathPart: string; fragment: string }[] = [];

  for (const { line, rawTarget } of iterateMarkdownLinkMatches(content)) {
    if (rawTarget.length === 0 || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTarget)) {
      continue;
    }

    const hashIndex = rawTarget.indexOf("#");
    if (hashIndex === -1) {
      continue;
    }

    const fragment = rawTarget.slice(hashIndex + 1);
    if (fragment.length === 0) {
      continue;
    }

    links.push({ line, pathPart: rawTarget.slice(0, hashIndex), fragment });
  }

  return links;
}

export async function collectMarkdownFiles(repoRoot: string) {
  const collected = new Set<string>();

  async function walkDirectory(absoluteDir: string, repoRelativeDir: string) {
    const entries = await readdir(absoluteDir, { withFileTypes: true });

    for (const entry of entries) {
      const absoluteEntryPath = path.join(absoluteDir, entry.name);
      const repoRelativePath = normalizeRepoRelative(path.join(repoRelativeDir, entry.name));

      if (shouldSkipSource(repoRelativePath)) {
        continue;
      }

      if (entry.isDirectory()) {
        await walkDirectory(absoluteEntryPath, repoRelativePath);
        continue;
      }

      if (entry.isFile()) {
        if (repoRelativePath.endsWith(".md")) {
          collected.add(repoRelativePath);
        }
        continue;
      }

      if (!entry.isSymbolicLink()) {
        continue;
      }

      const kind = await readPathKind(absoluteEntryPath);
      if (kind === "file" && repoRelativePath.endsWith(".md")) {
        collected.add(repoRelativePath);
      }
    }
  }

  for (const scanPath of DEFAULT_SCAN_PATHS) {
    const absolutePath = path.join(repoRoot, scanPath);

    let stats;
    try {
      stats = await lstat(absolutePath);
    } catch {
      continue;
    }

    const repoRelativePath = normalizeRepoRelative(scanPath);
    if (shouldSkipSource(repoRelativePath)) {
      continue;
    }

    if (stats.isDirectory()) {
      await walkDirectory(absolutePath, repoRelativePath);
      continue;
    }

    if (stats.isFile()) {
      if (repoRelativePath.endsWith(".md")) {
        collected.add(repoRelativePath);
      }
      continue;
    }

    if (!stats.isSymbolicLink()) {
      continue;
    }

    const kind = await readPathKind(absolutePath);
    if (kind === "file" && repoRelativePath.endsWith(".md")) {
      collected.add(repoRelativePath);
    }
  }

  return [...collected].sort();
}

async function loadIgnoreList(repoRoot: string, ignoreFileName = DEFAULT_IGNORE_FILE) {
  const ignorePath = path.join(repoRoot, ignoreFileName);

  try {
    const content = await readFile(ignorePath, "utf8");
    const ignored = new Set<string>();

    for (const line of content.split(/\r?\n/)) {
      const withoutComment = line.split("#", 1)[0]!.trim();
      if (withoutComment.length === 0) {
        continue;
      }
      ignored.add(normalizeRepoRelative(withoutComment));
    }

    return ignored;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return new Set<string>();
    }
    throw error;
  }
}

async function buildCandidateIndex(repoRoot: string) {
  const candidates: Candidate[] = [];

  async function walkDirectory(absoluteDir: string, repoRelativeDir = "") {
    const entries = await readdir(absoluteDir, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isDirectory() && DEFAULT_CANDIDATE_EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }

      const absoluteEntryPath = path.join(absoluteDir, entry.name);
      const repoRelativePath = normalizeRepoRelative(path.join(repoRelativeDir, entry.name));

      if (shouldSkipSource(repoRelativePath)) {
        continue;
      }

      const candidate = {
        repoRelativePath,
        absolutePath: absoluteEntryPath,
        parentDir: normalizeRepoRelative(path.dirname(repoRelativePath)),
        baseName: path.basename(repoRelativePath),
        baseNameLower: path.basename(repoRelativePath).toLowerCase(),
      };

      if (entry.isDirectory()) {
        candidates.push(candidate);
        await walkDirectory(absoluteEntryPath, repoRelativePath);
        continue;
      }

      if (entry.isFile()) {
        candidates.push(candidate);
        continue;
      }

      if (!entry.isSymbolicLink()) {
        continue;
      }

      if ((await readPathKind(absoluteEntryPath)) !== null) {
        candidates.push(candidate);
      }
    }
  }

  await walkDirectory(repoRoot);
  return candidates;
}

export function isInsideRepoRoot(repoRoot: string, candidatePath: string) {
  const relative = path.relative(repoRoot, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function levenshteinDistance(left: string, right: string) {
  if (left === right) {
    return 0;
  }

  if (left.length === 0) {
    return right.length;
  }

  if (right.length === 0) {
    return left.length;
  }

  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  const current = new Array<number>(right.length + 1).fill(0);

  for (let row = 1; row <= left.length; row += 1) {
    current[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      current[column] = Math.min(
        current[column - 1]! + 1,
        previous[column]! + 1,
        previous[column - 1]! + cost,
      );
    }
    previous.splice(0, previous.length, ...current);
  }

  return previous[right.length]!;
}

function toSuggestedRelativePath(sourceAbsolutePath: string, targetAbsolutePath: string) {
  return toPosixPath(path.relative(path.dirname(sourceAbsolutePath), targetAbsolutePath));
}

function suggestCorrection({ sourceAbsolutePath, attemptedName, attemptedParentPath, repoRoot, candidateIndex }: { sourceAbsolutePath: string; attemptedName: string; attemptedParentPath: string; repoRoot: string; candidateIndex: Candidate[] }) {
  if (attemptedName.length === 0) {
    return null;
  }

  const exactBaseNameMatches = candidateIndex.filter((candidate) => candidate.baseNameLower === attemptedName.toLowerCase());
  if (exactBaseNameMatches.length === 1) {
    return toSuggestedRelativePath(sourceAbsolutePath, exactBaseNameMatches[0]!.absolutePath);
  }

  if (!isInsideRepoRoot(repoRoot, attemptedParentPath)) {
    return null;
  }

  const attemptedParentRelative = normalizeRepoRelative(path.relative(repoRoot, attemptedParentPath));
  const nearbyCandidates = candidateIndex
    .filter((candidate) => candidate.parentDir === attemptedParentRelative)
    .map((candidate) => ({
      candidate,
      distance: levenshteinDistance(attemptedName.toLowerCase(), candidate.baseNameLower),
    }))
    .filter(({ distance }) => distance <= 2)
    .sort((left, right) => left.distance - right.distance || left.candidate.repoRelativePath.localeCompare(right.candidate.repoRelativePath));

  if (nearbyCandidates.length === 0) {
    return null;
  }

  if (nearbyCandidates.length > 1 && nearbyCandidates[0]!.distance === nearbyCandidates[1]!.distance) {
    return null;
  }

  return toSuggestedRelativePath(sourceAbsolutePath, nearbyCandidates[0]!.candidate.absolutePath);
}

export async function validateMarkdownLinks({ repoRoot = resolveDefaultRepoRoot() } = {}) {
  const absoluteRepoRoot = path.resolve(repoRoot);
  const scannedFiles = await collectMarkdownFiles(absoluteRepoRoot);
  const ignoredResolvedPaths = await loadIgnoreList(absoluteRepoRoot);
  let candidateIndex: Candidate[] | null = null;
  let candidateIndexUnavailable = false;
  const brokenLinks: BrokenLink[] = [];
  let checkedLinkCount = 0;

  async function getCandidateIndex() {
    if (candidateIndexUnavailable) {
      return [];
    }

    if (candidateIndex === null) {
      try {
        candidateIndex = await buildCandidateIndex(absoluteRepoRoot);
      } catch {
        candidateIndexUnavailable = true;
        return [];
      }
    }

    return candidateIndex;
  }

  for (const sourcePath of scannedFiles) {
    const sourceAbsolutePath = path.join(absoluteRepoRoot, sourcePath);
    const content = await readFile(sourceAbsolutePath, "utf8");
    const extractedLinks = extractRelativeMarkdownLinks(content);

    for (const extractedLink of extractedLinks) {
      const strippedTarget = stripFragment(extractedLink.rawTarget);
      if (strippedTarget.length === 0) {
        continue;
      }

      checkedLinkCount += 1;
      const resolvedAbsolutePath = path.resolve(path.dirname(sourceAbsolutePath), strippedTarget);
      const resolvedPath = normalizeRepoRelative(path.relative(absoluteRepoRoot, resolvedAbsolutePath));
      const resolvedInsideRepoRoot = isInsideRepoRoot(absoluteRepoRoot, resolvedAbsolutePath);

      if (resolvedInsideRepoRoot && ignoredResolvedPaths.has(resolvedPath)) {
        continue;
      }

      if (resolvedInsideRepoRoot && await pathExists(resolvedAbsolutePath)) {
        continue;
      }

      brokenLinks.push({
        sourcePath,
        line: extractedLink.line,
        rawTarget: extractedLink.rawTarget,
        resolvedPath,
        suggestion: resolvedInsideRepoRoot
          ? suggestCorrection({
            sourceAbsolutePath,
            attemptedName: path.basename(strippedTarget),
            attemptedParentPath: path.dirname(resolvedAbsolutePath),
            repoRoot: absoluteRepoRoot,
            candidateIndex: await getCandidateIndex(),
          })
          : null,
      });
    }
  }

  brokenLinks.sort((left, right) => {
    return left.sourcePath.localeCompare(right.sourcePath)
      || left.line - right.line
      || left.rawTarget.localeCompare(right.rawTarget);
  });

  return {
    ok: brokenLinks.length === 0,
    repoRoot: absoluteRepoRoot,
    scannedFiles,
    checkedLinkCount,
    ignoredResolvedPaths: [...ignoredResolvedPaths].sort(),
    brokenLinks,
  };
}

export function formatBrokenLinkReport(brokenLinks: readonly BrokenLink[]) {
  const lines = ["Broken markdown links found:"];

  for (const brokenLink of brokenLinks) {
    lines.push(`- ${brokenLink.sourcePath}:${brokenLink.line} -> ${brokenLink.rawTarget}`);
    lines.push(`  resolved: ${brokenLink.resolvedPath}`);
    if (brokenLink.suggestion) {
      lines.push(`  suggestion: ${brokenLink.suggestion}`);
    }
  }

  return lines.join("\n");
}

const okLine = (result: { scannedFiles: string[]; checkedLinkCount: number }) => `Markdown links OK (${result.scannedFiles.length} files, ${result.checkedLinkCount} links checked).\n`;

/** Run the validator, write the report (`err` for a broken-link report) and return the exit code. */
export async function run({ root = resolveDefaultRepoRoot(), out, err = out }: { root?: string; out: Sink; err?: Sink }) {
  const result = await validateMarkdownLinks({ repoRoot: root });
  if (result.ok) {
    out.write(okLine(result));
    return 0;
  }
  err.write(`${formatBrokenLinkReport(result.brokenLinks)}\n`);
  return 1;
}

// This command's error output is plain text, not the JSON envelope.
const failure = (error: unknown) => `Markdown link validation failed: ${error instanceof Error ? error.message : String(error)}`;
const isBrokenLinks = (error: unknown): error is Error => error instanceof Error && "brokenLinks" in error;

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof validateMarkdownLinks>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: async ({ repoRoot }) => {
    const result = await validateMarkdownLinks({ repoRoot });
    if (!result.ok) throw Object.assign(new Error(formatBrokenLinkReport(result.brokenLinks)), { brokenLinks: true });
    return result;
  },
  render: okLine,
  argumentExit: 2,
  // The parser throws only Error.
  formatArgumentError: (error) => (/^(?:Unknown|Unexpected) argument/.test((error as Error).message) ? `${(error as Error).message}\n\n${USAGE}` : failure(error)),
  formatError: (error) => (isBrokenLinks(error) ? error.message : failure(error)),
  errorExit: (error) => (isBrokenLinks(error) ? 1 : 2),
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
