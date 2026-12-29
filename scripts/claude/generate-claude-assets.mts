#!/usr/bin/env node
/**
 * Generate the Claude Code asset tree (.claude/agents, .claude/skills, and the plugin
 * manifest version in .claude/.claude-plugin/plugin.json) from the canonical Pi sources
 * (agents/*.agent.md, skills/<name>/SKILL.md) and the root package.json version. The sources
 * remain the single source of truth; the generated tree is committed and kept in sync by
 * `--check` (CI/test).
 *
 * Usage:
 *   node scripts/claude/generate-claude-assets.mjs            Write the .claude tree.
 *   node scripts/claude/generate-claude-assets.mjs --check    Exit non-zero if the committed
 *                                                             tree drifts from the sources.
 *   --repo-root <path>   Override the repo root (default: cwd).
 *   --help, -h           Print usage and exit 0 without writing anything.
 */
import fs from "node:fs";
import path from "node:path";

import { transformAgent, transformSkill, transformCommand, stripPiOnlyBlocks, rewriteCliInvocation, splitFrontmatter, isSkillExcludedFromClaude } from "@dev-loops/core/claude/asset-generation";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { COMMAND_OPTIONS, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { toolchainRootMismatch } from "../loop/_repo-root-resolver.mjs";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

export interface Asset {
  target: string;
  content: string;
}

/** Collect the generated assets as { target, content } pairs (target is repo-relative). */
export function collectGeneratedAssets({ repoRoot = process.cwd() } = {}) {
  const assets: Asset[] = [];

  // The dev-loops package version stamps the plugin manifest so the generated plugin tree cannot
  // drift against the published version. Read it once here.
  // Falls back to `latest` when no repo-root package.json is present (e.g. a consumer/fixture tree
  // that mirrors only agents/skills).
  let version = "latest";
  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    version = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? "latest";
  }

  // The plugin manifest's version must equal the package version (locked by the
  // claude-plugin-manifest contract test). Emitting the manifest as a generated asset makes a
  // release bump self-syncing and lets --check catch a stale manifest at asset-check time.
  // Non-version fields stay hand-authored: the committed manifest is the source, only the
  // version field is stamped.
  const manifestRel = ".claude/.claude-plugin/plugin.json";
  const manifestAbs = path.join(repoRoot, manifestRel);
  if (fs.existsSync(manifestAbs) && version !== "latest") {
    const manifest = JSON.parse(fs.readFileSync(manifestAbs, "utf8"));
    manifest.version = version;
    assets.push({ target: manifestRel, content: JSON.stringify(manifest, null, 2) + "\n" });
  }

  const agentsDir = path.join(repoRoot, "agents");
  if (fs.existsSync(agentsDir)) {
    for (const entry of fs.readdirSync(agentsDir).sort()) {
      if (!entry.endsWith(".agent.md")) continue;
      const source = `agents/${entry}`;
      const raw = fs.readFileSync(path.join(repoRoot, source), "utf8");
      const base = entry.slice(0, -".agent.md".length);
      assets.push({ target: `.claude/agents/${base}.md`, content: transformAgent({ source, raw }) });
    }
  }

  // Direct slash commands: thin generated wrappers over the public dev-loop contract,
  // one `.claude/commands/<name>.md` per `commands/<name>.command.md` source. No routing logic.
  const commandsDir = path.join(repoRoot, "commands");
  if (fs.existsSync(commandsDir)) {
    for (const entry of fs.readdirSync(commandsDir).sort()) {
      if (!entry.endsWith(".command.md")) continue;
      const source = `commands/${entry}`;
      const raw = fs.readFileSync(path.join(repoRoot, source), "utf8");
      const base = entry.slice(0, -".command.md".length);
      assets.push({ target: `.claude/commands/${base}.md`, content: transformCommand({ source, raw }) });
    }
  }

  const skillsDir = path.join(repoRoot, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const source = `skills/${entry.name}/SKILL.md`;
      const abs = path.join(repoRoot, source);
      if (!fs.existsSync(abs)) continue; // e.g. skills/docs/ holds shared docs, not a SKILL.md
      const raw = fs.readFileSync(abs, "utf8");
      const { frontmatter } = splitFrontmatter(raw, source);
      if (isSkillExcludedFromClaude(frontmatter)) {
        continue;
      }
      assets.push({ target: `.claude/skills/${entry.name}/SKILL.md`, content: transformSkill({ source, raw }) });
    }
  }

  // Bundle the shared markdown the generated skills reference via relative links so they resolve
  // inside the .claude/ tree. The skills live at .claude/skills/<name>/, so:
  //   `../docs/<contract>.md`        → .claude/skills/docs/<contract>.md      (skills/docs/*.md)
  //   `../dev-loop/templates/<t>.md` → .claude/skills/dev-loop/templates/<t>.md (skills/dev-loop/templates/*.md)
  // Copied verbatim; the no-drift test keeps them in sync with source. (Repo-root `../../` refs —
  // PLAN.md/AGENTS.md/docs/phases — point at the *consumer project's* files and are out of scope.)
  for (const [srcRel, targetRel] of [
    ["skills/docs", ".claude/skills/docs"],
    ["skills/dev-loop/templates", ".claude/skills/dev-loop/templates"],
  ]) {
    assets.push(...collectBundle(repoRoot, srcRel, targetRel));
  }

  // Self-contained hook bundle. The PreToolUse/PostToolUse hook scripts under
  // .claude/hooks/ ship inside the Claude plugin, which has no node_modules — so they cannot
  // import `@dev-loops/core` (it is unresolvable from the plugin cache and crashes the hook on
  // load). Vendor the pure deciders/classifiers they need as self-contained relative `_*.mjs`
  // modules generated from the canonical core sources, with cross-module imports rewritten to
  // local paths. The no-drift check keeps them in sync with packages/core/src.
  assets.push(...collectHookBundle(repoRoot));

  return assets;
}

/**
 * The core modules vendored into `.claude/hooks/` for the self-contained hook bundle, keyed by
 * target. `rewrites` rewrites cross-module import specifiers to the sibling vendored copies; node:
 * builtins are left untouched.
 */
const HOOK_BUNDLE: Record<string, { source: string; rewrites: [string, string][] }> = {
  ".claude/hooks/_bash-command-classify.mjs": { source: "packages/core/src/loop/bash-command-classify.mjs", rewrites: [] },
  // The harness-neutral Bash-gate deny rules, vendored so the Claude PreToolUse hook reaches them
  // without `@dev-loops/core` (unresolvable from the plugin cache).
  ".claude/hooks/_bash-gate-decisions.mjs": {
    source: "packages/core/src/loop/bash-gate-decisions.mjs",
    rewrites: [["\"./bash-command-classify.mjs\"", "\"./_bash-command-classify.mjs\""], ["\"./work-order-digest.mjs\"", "\"./_work-order-digest.mjs\""]],
  },
  ".claude/hooks/_run-context.mjs": { source: "packages/core/src/loop/run-context.mjs", rewrites: [["\"./harness-detect.mjs\"", "\"./_harness-detect.mjs\""]] },
  ".claude/hooks/_harness-detect.mjs": { source: "packages/core/src/loop/harness-detect.mjs", rewrites: [] },
  ".claude/hooks/_hook-decisions.mjs": {
    source: "packages/core/src/claude/hook-decisions.mjs",
    rewrites: [
      ['"../loop/bash-command-classify.mjs"', '"./_bash-command-classify.mjs"'],
      ['"../loop/run-context.mjs"', '"./_run-context.mjs"'],
      ['"../loop/bash-gate-decisions.mjs"', '"./_bash-gate-decisions.mjs"'],
      ['"../loop/worktree-guard.mjs"', '"./_worktree-guard.mjs"'],
      ['"../loop/work-order-digest.mjs"', '"./_work-order-digest.mjs"'],
    ],
  },
  ".claude/hooks/_worktree-guard.mjs": { source: "packages/core/src/loop/worktree-guard.mjs", rewrites: [] },
  // Fixer grant loader binds each plan to its workOrderDigest (ADR 0106).
  ".claude/hooks/_work-order-digest.mjs": { source: "packages/core/src/loop/work-order-digest.mjs", rewrites: [] },
  // One retirement predicate for the pull and the fixer hooks (ADR 0107).
  ".claude/hooks/_gate-round-retirement.mjs": { source: "packages/core/src/loop/gate-round-retirement.mjs", rewrites: [] },
  // Ask-dialog merge approval record and its path guard (ADR 0315).
  ".claude/hooks/_ask-merge-approval.mjs": {
    source: "packages/core/src/github/ask-merge-approval.mjs",
    rewrites: [
      ['"./ask-question-texts.mjs"', '"./_ask-question-texts.mjs"'],
      ['"./merge-owner-grant.mjs"', '"./_merge-owner-grant.mjs"'],
    ],
  },
  ".claude/hooks/_ask-question-texts.mjs": { source: "packages/core/src/github/ask-question-texts.mjs", rewrites: [] },
  ".claude/hooks/_merge-owner-grant.mjs": {
    source: "packages/core/src/github/merge-owner-grant.mjs",
    rewrites: [
      ['"../loop/bash-command-classify.mjs"', '"./_bash-command-classify.mjs"'],
      ['"./ask-merge-approval.mjs"', '"./_ask-merge-approval.mjs"'],
    ],
  },
};

/** Generated hook-mirror paths; the size budget counts their `packages/core` sources instead. */
export const HOOK_BUNDLE_TARGETS = Object.freeze(Object.keys(HOOK_BUNDLE));

/** Marker that identifies a generated hook-bundle module (a JS comment, distinct from the
 * markdown `<!-- GENERATED -->` banner used by generated skills/agents/docs). Used both to
 * stamp generated bundle modules and to scope orphan detection to them within `.claude/hooks/`. */
const HOOK_BUNDLE_BANNER_PREFIX = "// GENERATED from ";

/** Collect the vendored self-contained hook bundle modules. */
function collectHookBundle(repoRoot: string) {
  const out: Asset[] = [];
  for (const [target, { source, rewrites }] of Object.entries(HOOK_BUNDLE)) {
    const abs = path.join(repoRoot, source);
    if (!fs.existsSync(abs)) continue; // no-op when core sources are absent (e.g. consumer tree)
    let body = fs.readFileSync(abs, "utf8");
    for (const [from, to] of rewrites) body = body.split(from).join(to);
    const banner = `${HOOK_BUNDLE_BANNER_PREFIX}${source} by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.\n`;
    out.push({ target, content: banner + body });
  }
  return out;
}

/**
 * Recursively collect `*.md` files under a source dir as {target, content} bundle assets.
 * Bodies are passed through `stripPiOnlyBlocks` and `rewriteCliInvocation` (the Pi source token becomes the `dev-loops-run` launcher form, ADR 0118) so bundled contract docs can scope Pi-runtime
 * prose out of the Claude copies via `<!-- pi-only -->` markers (a no-op for marker-free docs,
 * so the existing verbatim bundle is unchanged).
 */
function collectBundle(repoRoot: string, srcRel: string, targetRel: string) {
  const out: Asset[] = [];
  const absDir = path.join(repoRoot, srcRel);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      out.push(...collectBundle(repoRoot, `${srcRel}/${entry.name}`, `${targetRel}/${entry.name}`));
    } else if (entry.name.endsWith(".md")) {
      out.push({
        target: `${targetRel}/${entry.name}`,
        content: rewriteCliInvocation(stripPiOnlyBlocks(fs.readFileSync(path.join(absDir, entry.name), "utf8"))),
      });
    }
  }
  return out;
}

/** Write the generated assets to disk. Returns the list of written targets. */
export function writeAssets(assets: readonly Asset[], { repoRoot = process.cwd() } = {}) {
  for (const { target, content } of assets) {
    const abs = path.join(repoRoot, target);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return assets.map((a) => a.target);
}

/** Recursively list committed files under a `.claude/` subtree (repo-relative, sorted). */
function listFilesRecursive(repoRoot: string, rel: string) {
  const out: string[] = [];
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) out.push(...listFilesRecursive(repoRoot, `${rel}/${entry.name}`));
    else out.push(`${rel}/${entry.name}`);
  }
  return out;
}

/**
 * List committed generated-asset files currently on disk (repo-relative, posix separators).
 * Recurses the whole `.claude/agents` + `.claude/skills` trees so stale orphans — including
 * bundled docs/templates whose source was removed — are detected, not just SKILL.md files.
 */
function listExistingAssetFiles(repoRoot: string) {
  const files = [
    ...listFilesRecursive(repoRoot, ".claude/agents"),
    ...listFilesRecursive(repoRoot, ".claude/commands"),
    ...listFilesRecursive(repoRoot, ".claude/skills"),
  ];
  // `.claude/hooks/` mixes hand-authored scripts (hooks.json, _hook-io.mjs, _fixer-grants.mjs, the three hook
  // scripts) with generated bundle modules. Only the generated ones — identified by the
  // generator banner — participate in orphan detection, so a dropped/renamed HOOK_BUNDLE entry
  // is caught without false-flagging the hand-authored files.
  for (const rel of listFilesRecursive(repoRoot, ".claude/hooks")) {
    const abs = path.join(repoRoot, rel);
    try {
      if (fs.readFileSync(abs, "utf8").startsWith(HOOK_BUNDLE_BANNER_PREFIX)) files.push(rel);
    } catch {
      // unreadable — skip
    }
  }
  return files;
}

/**
 * Compare generated assets against the committed tree. Returns drifted targets, covering both
 * missing/out-of-date generated files AND orphaned committed files no longer produced by a
 * source (e.g. after a source agent/skill is renamed or removed).
 */
export function checkAssets(assets: readonly Asset[], { repoRoot = process.cwd() } = {}) {
  const drifted: { target: string; reason: string }[] = [];
  const expected = new Set(assets.map((a) => a.target));
  for (const { target, content } of assets) {
    const abs = path.join(repoRoot, target);
    const current = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
    if (current !== content) {
      drifted.push({ target, reason: current === null ? "missing" : "out-of-date" });
    }
  }
  for (const existing of listExistingAssetFiles(repoRoot)) {
    if (!expected.has(existing)) {
      drifted.push({ target: existing, reason: "orphaned" });
    }
  }
  return drifted;
}

const USAGE = "Usage: node scripts/claude/generate-claude-assets.mjs [--check] [--repo-root <path>] [--help]";

const OPTIONS: Record<string, OptionSpec> = {
  help: COMMAND_OPTIONS.help,
  check: { type: "boolean", inline: "refuse" },
  "repo-root": { type: "string" },
};

interface Args extends OutputOptions {
  check?: boolean;
  repoRoot?: string;
}

interface Report {
  ok: boolean;
  written?: string[];
  checked?: number;
  error?: string;
  drifted?: ReturnType<typeof checkAssets>;
}

function operate({ check, repoRoot: value }: Args): Report {
  let repoRoot = process.cwd();
  if (value !== undefined) {
    repoRoot = value;
    const mismatch = toolchainRootMismatch(path.resolve(value), "scripts/claude/generate-claude-assets.mjs");
    if (mismatch) throw new Error(mismatch);
  }

  const assets = collectGeneratedAssets({ repoRoot });
  if (!check) return { ok: true, written: writeAssets(assets, { repoRoot }) };

  const drifted = checkAssets(assets, { repoRoot });
  if (drifted.length > 0) return { ok: false, error: "generated .claude assets are out of date", drifted };
  return { ok: true, checked: assets.length };
}

function argumentError(error: unknown) {
  // The parser throws only Error.
  const line = (error as Error).message === "Missing value for --repo-root"
    ? JSON.stringify({ ok: false, error: "--repo-root requires a path value" })
    : formatCliError(error);
  return `${line}\n${USAGE}`;
}

const SHELL: CommandShell<Args, Report> = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs<Args>(argv, OPTIONS, null),
  operate,
  // The write and drift reports are indented; a passing check is one line.
  render: (result) => {
    if (result.written) return `${JSON.stringify(result, null, 2)}\n`;
    return result.ok ? undefined : `${JSON.stringify(result, null, 2)}\nRun \`node scripts/claude/generate-claude-assets.mts\` and commit the result.\n`;
  },
  outputToStderr: (result) => !result.ok,
  exitCode: ({ ok }, _options, code) => (ok ? code : 1),
  formatArgumentError: argumentError,
  formatError: formatCliError,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
