#!/usr/bin/env node
/**
 * Provision a freshly-created worktree with the gitignored files/dirs the app
 * and tests need, copied/symlinked from the main checkout per `.devloops`
 * `worktree.entries` (mode: copy/link).
 *
 * - Sources resolve against the main checkout (`--repo-root`), never cwd.
 * - Entries are repo-relative literal paths OR glob patterns (native fsp.glob).
 * - copy = `fs.cp(recursive)`; link = absolute symlink into the main checkout.
 * - Every resolved source MUST resolve inside the main checkout (traversal guard).
 * - Fail-soft: a missing source / empty glob logs one warning and continues.
 * - Idempotent: skips a dest that is already correct.
 * - Does NOT install dependencies (`ensure-worktree.mjs` installs the dependencies).
 *
 * Also (unconditionally, independent of .devloops): links the workspace
 * packages node_modules/@dev-loops/{core,gh-wire} -> ../../packages/{core,gh-wire}
 * (relative, pointing at the WORKTREE's own packages). Without a dependency install in a
 * fresh worktree there is no node_modules at all, so `@dev-loops/*` imports
 * resolve UP-TREE to the nearest ancestor node_modules (the main checkout's) —
 * silently testing main's packages instead of the branch's. Stale/broken links are
 * replaced; a real file/dir already occupying the slot is left alone
 * (dest-conflict, never clobbered).
 *
 * In a dev-loops checkout (package.json names `dev-loops`, `agents/` exists) it also
 * renders the Pi-valid `.pi/agents` set from that checkout's own `agents/` (action
 * `mode: "render"`), independent of .devloops, unless the branch still tracks
 * `.pi/agents` (then a `mode: "skip"` action records why).
 *
 * Prints a JSON summary of actions to stdout. Never throws on a per-entry
 * problem; exits 0 unless its own arguments are invalid.
 */
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { parseArgs } from "node:util";
import { loadDevLoopConfig, resolveWorktreeConfig } from "@dev-loops/core/config";
import { resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";

const USAGE = `Usage:
  provision-worktree.mjs --worktree-path <p> --repo-root <p>
Provision a worktree with gitignored files/dirs from the main checkout,
driven by .devloops worktree.entries (mode: copy/link). A dev-loops checkout also
gets its .pi/agents set rendered from its own agents/ (mode: render), or skipped when tracked.
Required:
  --worktree-path <p>   Absolute path to the target worktree.
  --repo-root <p>       Absolute path to the main checkout (source of files).
Optional:
  -h, --help            Show this help.
Output (stdout, JSON):
  { "ok": true, "actions": [ { "mode": "copy"|"link"|"skip"|"reject"|"render", ... } ],
    "summary": { "copied": n, "linked": n, "skipped": n, "rejected": n,
                 "warnings": n } }

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

export function parseProvisionWorktreeCliArgs(argv) {
  const options = { help: false, worktreePath: undefined, repoRoot: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      "worktree-path": { type: "string" },
      "repo-root": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "worktree-path") {
      options.worktreePath = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (token.name === "repo-root") {
      options.repoRoot = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.worktreePath) throw parseError("Missing required --worktree-path");
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  return options;
}

/**
 * Resolve a repo-relative entry (literal or glob) to matched absolute sources
 * inside repoRoot. Returns `{ matches: string[], traversal: string[] }`.
 * `traversal` holds matches that escaped repoRoot (rejected by caller).
 */
async function expandEntry(entry, repoRoot) {
  const matches = [];
  const traversal = [];
  const isGlob = /[*?[\]{}]/.test(entry);
  const inside = (abs) => abs === repoRoot || abs.startsWith(repoRoot + path.sep);

  if (isGlob) {
    // native fsp.glob (Node >=22) — expand against the main checkout.
    for await (const rel of fsp.glob(entry, { cwd: repoRoot })) {
      const abs = path.resolve(repoRoot, rel);
      (inside(abs) ? matches : traversal).push(abs);
    }
  } else {
    const abs = path.resolve(repoRoot, entry);
    (inside(abs) ? matches : traversal).push(abs);
  }
  return { matches, traversal };
}

async function pathExists(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `abs` is, or sits under, a `node_modules` directory. A
 * source entry resolving under node_modules would link/copy the MAIN checkout's
 * installed dependencies into the worktree, silently testing main's deps instead
 * of the branch's (WORKTREE-DEPS-ISOLATED). Such entries are rejected by the
 * provisioning loop below, mirroring the existing {mode:"reject", reason:"traversal"}
 * shape with a distinct reason so the failure is attributable.
 */
function isUnderNodeModules(abs, root) {
  // Reject only sources that resolve under THIS repo's node_modules (root/
  // node_modules), never a node_modules component in an ancestor dir: a repos
  // installed under a path named node_modules (e.g. /work/node_modules/dev-
  // loops) must not have every provisioning entry rejected (WORKTREE-DEPS-
  // ISOLATED applies to the main checkout's dependencies, not to arbitrary
  // path segments).
  const rootModules = path.join(path.resolve(root), "node_modules");
  const target = path.resolve(abs);
  return target === rootModules || target.startsWith(`${rootModules}${path.sep}`);
}

/**
 * The lexical `inside()` guard in expandEntry can't see through symlinks: a
 * source that is itself a symlink (or sits under a symlinked dir) pointing
 * OUTSIDE repoRoot resolves clean lexically but escapes on realpath. Re-check
 * the realpath here BEFORE any copy/link. Returns true when the resolved
 * source is genuinely inside repoRoot. Non-existent source → treat as inside
 * (the copy/link helpers handle missing sources with their own warning).
 */
async function realpathInside(src, repoRoot) {
  let real;
  try {
    real = await fsp.realpath(src);
  } catch {
    return true; // missing/broken — let the copy/link helper report it
  }
  const realRoot = await fsp.realpath(repoRoot).catch(() => repoRoot);
  return real === realRoot || real.startsWith(realRoot + path.sep);
}

/** Copy: idempotent skip when dest already exists (worktree reuse). */
async function provisionCopy(src, dest, logWarn) {
  if (!(await pathExists(src))) {
    logWarn(`copyOnInit source missing, skipping: ${src}`);
    return { mode: "skip", reason: "source-missing", src, dest };
  }
  if (await pathExists(dest)) return { mode: "skip", reason: "exists", src, dest };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.cp(src, dest, { recursive: true });
  return { mode: "copy", src, dest };
}

/** Symlink: absolute link into the main checkout. Idempotent when correct. */
async function provisionLink(src, dest, logWarn) {
  if (!(await pathExists(src))) {
    logWarn(`linkOnInit source missing, skipping: ${src}`);
    return { mode: "skip", reason: "source-missing", src, dest };
  }
  const existing = await fsp.readlink(dest).catch(() => null);
  if (existing !== null) {
    if (path.resolve(path.dirname(dest), existing) === src) {
      return { mode: "skip", reason: "exists", src, dest };
    }
    return { mode: "skip", reason: "dest-conflict", src, dest };
  }
  if (await pathExists(dest)) return { mode: "skip", reason: "dest-conflict", src, dest };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.symlink(src, dest); // absolute target — survives worktree moves under tmp/
  return { mode: "link", src, dest };
}

/**
 * Ensure node_modules/@dev-loops/<name> -> ../../packages/<name> (relative) in the
 * worktree, pointing at the worktree's OWN package — never the main
 * checkout's. Idempotent: a correct link is a no-op; a stale/broken
 * link is replaced; a real file/dir at the dest is a dest-conflict skip
 * (never clobbered). node_modules is gitignored repo-wide, so this link is
 * always untracked.
 */
async function ensureWorkspaceLink(worktreePath, name, logWarn) {
  const pkgDir = path.join(worktreePath, "packages", name);
  const scopeDir = path.join(worktreePath, "node_modules", "@dev-loops");
  const linkPath = path.join(scopeDir, name);

  if (!(await pathExists(pkgDir))) {
    logWarn(`workspace self-link source missing, skipping: ${pkgDir}`);
    return { mode: "skip", reason: "source-missing", src: pkgDir, dest: linkPath };
  }

  const relTarget = path.relative(scopeDir, pkgDir);
  const existing = await fsp.readlink(linkPath).catch(() => null);
  if (existing !== null) {
    // Only the exact RELATIVE target is idempotent. An absolute (or otherwise
    // differently-spelled) link that happens to resolve correctly is
    // normalized to the relative form — absolute links break when the
    // worktree moves under tmp/.
    if (existing === relTarget) {
      return { mode: "skip", reason: "exists", src: pkgDir, dest: linkPath };
    }
    await fsp.rm(linkPath, { force: true }); // stale/absolute/broken — replace below
  } else if (await pathExists(linkPath)) {
    logWarn(`workspace self-link dest conflict (not a symlink), skipping: ${linkPath}`);
    return { mode: "skip", reason: "dest-conflict", src: pkgDir, dest: linkPath };
  }

  await fsp.mkdir(scopeDir, { recursive: true });
  await fsp.symlink(relTarget, linkPath);
  return { mode: "link", src: pkgDir, dest: linkPath };
}

export async function provisionWorktree({ worktreePath, repoRoot }, { loadConfig = loadDevLoopConfig } = {}) {
  const root = path.resolve(repoRoot);
  const dst = path.resolve(worktreePath);
  const actions = [];
  const warnings = [];
  const logWarn = (msg) => {
    warnings.push(msg);
    process.stderr.write(`[provision-worktree] WARN ${msg}\n`);
  };

  // Fail-closed (repo convention): a config that failed to load/validate is
  // treated as EMPTY — zero provisioning actions, one WARN. We never act on an
  // unvalidated config (a bad entry could copy/link the wrong source).
  const { config, errors } = await loadConfig({ repoRoot: root });
  const safeConfig = errors && errors.length > 0 ? null : config;
  if (safeConfig === null && errors && errors.length > 0) {
    logWarn(`dev-loop config invalid (${errors.length} error(s)) — provisioning EMPTY config (no copy/link)`);
  }
  const { copyOnInit, linkOnInit } = resolveWorktreeConfig(safeConfig);

  for (const [entries, kind] of [[copyOnInit, "copy"], [linkOnInit, "link"]]) {
    for (const entry of entries) {
      const { matches, traversal } = await expandEntry(entry, root);
      for (const abs of traversal) {
        logWarn(`rejected (outside main checkout): ${entry} → ${abs}`);
        actions.push({ mode: "reject", reason: "traversal", entry, src: abs });
      }
      if (matches.length === 0 && traversal.length === 0) {
        logWarn(`no match for ${kind}OnInit entry: ${entry}`);
        actions.push({ mode: "skip", reason: "no-match", entry });
        continue;
      }
      for (const src of matches) {
        // Reject any entry whose resolved source is, or sits under, node_modules:
        // provisioning must never mirror the main checkout's installed
        // dependencies into a worktree (WORKTREE-DEPS-ISOLATED). Same reject shape
        // as the traversal guards.
        if (isUnderNodeModules(src, root)) {
          logWarn(`rejected (node_modules source): ${entry} → ${src}`);
          actions.push({ mode: "reject", reason: "node_modules", entry, src });
          continue;
        }
        // Symlink-aware traversal guard: a source whose realpath escapes the
        // main checkout is rejected before any copy/link (the lexical inside()
        // above cannot see through symlinks).
        if (!(await realpathInside(src, root))) {
          logWarn(`rejected (symlink escapes main checkout): ${entry} → ${src}`);
          actions.push({ mode: "reject", reason: "traversal", entry, src });
          continue;
        }
        const dest = path.join(dst, path.relative(root, src));
        // Fail-soft per the header promise: a per-entry copy/link failure (e.g.
        // EACCES, dest conflict the helper didn't catch) logs ONE WARN, records
        // a skip action, and continues — it never aborts the whole run.
        try {
          const res = kind === "copy"
            ? await provisionCopy(src, dest, logWarn)
            : await provisionLink(src, dest, logWarn);
          actions.push({ entry, ...res });
        } catch (err) {
          const msg = (err && err.message) ? err.message : String(err);
          logWarn(`${kind} failed, skipping: ${src} → ${dest}: ${msg}`);
          actions.push({ entry, mode: "skip", reason: `${kind}-failed: ${msg}`, src, dest });
        }
      }
    }
  }

  // Unconditional (not driven by .devloops, still applies under a fail-closed
  // empty config) — the worktree's own package resolution is a structural
  // need, not an opt-in copy/link entry.
  for (const name of ["core", "gh-wire"]) {
    const entry = `node_modules/@dev-loops/${name}`;
    try {
      const selfLink = await ensureWorkspaceLink(dst, name, logWarn);
      actions.push({ entry, ...selfLink });
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      logWarn(`workspace self-link failed, skipping: ${msg}`);
      actions.push({
        entry,
        mode: "skip",
        reason: `link-failed: ${msg}`,
        src: path.join(dst, "packages", name),
        dest: path.join(dst, entry),
      });
    }
  }

  // `.pi/agents` is untracked; render the Pi-valid agent set from the worktree's own
  // agents/ sources, only in a dev-loops checkout (package name "dev-loops" plus an agents/ dir).
  // Lazy import of a plain .mjs: loads under Node from an installed package.
  const isDevLoopsCheckout = async () => {
    try {
      const pkg = JSON.parse(await fsp.readFile(path.join(dst, "package.json"), "utf8"));
      return pkg?.name === "dev-loops" && await pathExists(path.join(dst, "agents"));
    } catch {
      return false;
    }
  };
  // A branch that predates the untracking still tracks .pi/agents; rendering would dirty it.
  // Fail-soft: a git error means "not tracked".
  const trackedPiAgents = () => {
    try {
      return execFileSync("git", ["-C", dst, "ls-files", ".pi/agents"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides() }).trim() !== "";
    } catch {
      return false;
    }
  };
  try {
    if (await isDevLoopsCheckout()) {
      if (trackedPiAgents()) {
        actions.push({ entry: ".pi/agents", mode: "skip", reason: "pi-agents-tracked: .pi/agents is tracked in the worktree index; rebase or merge onto main first, then provision again" });
      } else {
        const { renderProjectAgents } = await import("../lib/pi-agent-render.mts");
        // The worktree branch may change Pi model/role mapping: pin from the worktree's own config, not the main checkout's.
        const { config: dstConfig, errors: dstErrors } = await loadConfig({ repoRoot: dst });
        const dstSafeConfig = dstErrors && dstErrors.length > 0 ? null : dstConfig;
        renderProjectAgents(dst, path.join(dst, "agents"), (role) => resolveRoleModel(dstSafeConfig, { role, harness: "pi" }));
        actions.push({ entry: ".pi/agents", mode: "render", dest: path.join(dst, ".pi", "agents") });
      }
    }
  } catch (err) {
    const msg = (err && err.message) ? err.message : String(err);
    logWarn(`pi agent render failed, skipping: ${msg}`);
    actions.push({ entry: ".pi/agents", mode: "skip", reason: `render-failed: ${msg}` });
  }

  const summary = { copied: 0, linked: 0, skipped: 0, rejected: 0, warnings: warnings.length };
  for (const a of actions) {
    if (a.mode === "copy") summary.copied++;
    else if (a.mode === "link") summary.linked++;
    else if (a.mode === "skip") summary.skipped++;
    else if (a.mode === "reject") summary.rejected++;
  }
  return { ok: true, actions, summary };
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseProvisionWorktreeCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await provisionWorktree(options);
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
