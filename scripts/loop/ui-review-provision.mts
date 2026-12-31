#!/usr/bin/env node
/**
 * CLI wrapper for the ui_review provision+boot orchestrator.
 *
 * Provisions an isolated worktree for a PR head (create-or-reuse + provision),
 * runs a lockfile-matched frozen install on a dependency-lock delta or a
 * missing node_modules, then runs pending dev-DB migrations
 * (destructive ones fail closed pending ack), boots the branch's app via the
 * project's declared run recipe, and waits on an HTTP readiness probe.
 *
 * This is a thin adapter: it wires real IO seams (git worktree, config, the
 * lockfile-matched install, shell migration commands, spawn, HTTP probe) into the pure core
 * orchestrator (packages/core/src/loop/ui-review-provision.mts).
 */
import { execFileSync, spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveUiReviewRunRecipe } from "@dev-loops/core/config/ui-review-recipes";
import { provisionAndBoot } from "@dev-loops/core/loop/ui-review-provision";
import { isMainCheckout, isListedWorktree, parseMainWorktreePath, parseAllWorktreePaths } from "@dev-loops/core/loop/worktree-guard";
import { ensureWorktree } from "./ensure-worktree.mts";
import { readDestructiveAck } from "./_ui-review-helpers.mts";
import { INSTALL_ENV_HINT, installEnv } from "./_worktree-deps.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  ui-review-provision.mjs --repo-root <p> --pr <n> [--branch <name>] [--ack-destructive-migration] [--out <p>]
Provision an isolated worktree for a PR head and boot the branch's app to a
ready state (Stage 1 of the ui_review route).
Required:
  --repo-root <p>                 Absolute path to the primary checkout.
  --pr <n>                        PR number whose head is provisioned.
Optional:
  --branch <name>                 Branch used only to CREATE the worktree
                                  (default: pr-<n>). The worktree is then pinned
                                  DETACHED onto a local mirror of refs/pull/<n>/head regardless, so
                                  this no longer decides which code is reviewed.
  --ack-destructive-migration     Acknowledge + unblock a destructive migration.
  --out <p>                       Also write the result JSON to <p> (pass it to the next stage; no shell redirect).
  -h, --help                      Show this help.
Output (stdout, JSON):
  { "ok": bool, "stopped": bool, "stopReason": string|null,
    "worktreePath": <p>, "headSha": <sha|null>, "depInstall": {...}, "migrations": {...},
    "boot": { "ready": bool, "attempts": n, ... }, "findings": [...], "logs": [...],
    "recovery": string (ready-url-in-use, dependency install and broken settings stops) }
A broken settings file exits 1.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

/** `repoRoot` and `pr` are set unless `help` is. */
interface Args extends OutputOptions {
  repoRoot: string;
  pr: number;
  branch?: string;
  ackDestructiveMigration?: boolean;
  out?: string;
}

type ProvisionSeams = NonNullable<Parameters<typeof provisionAndBoot>[1]>;
type MigrateArgs = Parameters<ProvisionSeams["inspectMigrations"]>[0];
type Recipe = MigrateArgs["recipe"] & {
  command: string;
  migrate: { statusCommand: string; applyCommand: string; destructivePattern: string };
};

function parsePositiveInt(value: unknown, flag: string) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw parseError(`${flag} must be a positive integer`);
  return n;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "repo-root": { type: "string" },
  pr: { type: "string" },
  branch: { type: "string" },
  // Bare flag or `=true` acks; an explicit `=false`/`=0`/`=no` must NOT ack
  // (fail closed — a destructive migration stays blocked unless truly asked).
  "ack-destructive-migration": { type: "boolean", read: readDestructiveAck },
  out: { type: "string" },
};

export function parseUiReviewProvisionCliArgs(argv: string[]): Args {
  const options = { ackDestructiveMigration: false, ...parseCommandArgs<Args>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (options.help) return options;
  if (options.pr !== undefined) options.pr = parsePositiveInt(options.pr, "--pr");
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  if (options.pr === undefined) throw parseError("Missing required --pr");
  return options;
}

/** Run a shell command in `cwd`, capturing stdout. Throws on non-zero exit. */
function runShell(command: string, cwd: string) {
  return execFileSync("sh", ["-c", command], { cwd, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Read a file's text, or null when absent/unreadable. */
function readOrNull(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Supported lockfiles in priority order; the first one present in the worktree wins. */
export const LOCKFILES: { lock: string; command: () => [string, string[]] }[] = [
  { lock: "bun.lock", command: () => [process.env.BUN_BIN || "bun", ["install", "--frozen-lockfile"]] },
  { lock: "pnpm-lock.yaml", command: () => ["pnpm", ["install", "--frozen-lockfile"]] },
  { lock: "package-lock.json", command: () => ["npm", ["ci"]] },
  { lock: "yarn.lock", command: () => ["yarn", ["install", "--frozen-lockfile"]] },
];

/** The lockfile entry present in `dir`, or null. */
export function detectLockfile(dir: string) {
  return LOCKFILES.find(({ lock }) => readOrNull(path.join(dir, lock)) !== null) ?? null;
}

/**
 * Dependency delta for the worktree's lockfile (bun/pnpm/npm/yarn). Changed when
 * the lock differs from the primary checkout's, or when the worktree has no
 * node_modules entry at all (a fresh worktree cannot boot without one).
 */
export function detectDepDelta({ repoRoot, worktreePath }: { repoRoot: string; worktreePath: string }) {
  const entry = detectLockfile(worktreePath);
  if (!entry) return Promise.resolve({ changed: false, detail: "no supported lockfile (bun.lock, pnpm-lock.yaml, package-lock.json, yarn.lock) in the worktree" });
  let hasModules = true;
  try {
    lstatSync(path.join(worktreePath, "node_modules"));
    // provisioning itself creates node_modules/@dev-loops/core, so a dir holding only
    // that link (or dot-entries) is not an installed tree.
    hasModules = readdirSync(path.join(worktreePath, "node_modules")).some((e) => e !== "@dev-loops" && !e.startsWith("."));
  } catch {
    hasModules = false;
  }
  if (!hasModules) return Promise.resolve({ changed: true, detail: `${entry.lock} present but worktree has no node_modules` });
  if (readOrNull(path.join(repoRoot, entry.lock)) !== readOrNull(path.join(worktreePath, entry.lock))) {
    return Promise.resolve({ changed: true, detail: `${entry.lock} differs` });
  }
  return Promise.resolve({ changed: false, detail: `${entry.lock} identical` });
}

/**
 * Ensure the worktree owns its node_modules before installing. linkOnInit can
 * symlink node_modules into the primary checkout; running `bun install` through
 * that symlink would write into the primary's real node_modules — mutating
 * shared deps. Replace a symlinked node_modules with a real (empty) directory so
 * the install is isolated to the worktree, leaving the primary untouched.
 *
 * Note: materializing to an empty dir makes `bun install` reinstall the full
 * tree (not just the lock delta). If that install cost matters, copy the
 * primary's real node_modules into the worktree first for an incremental
 * reconcile.
 *
 * @returns {boolean} true when a symlinked node_modules was materialized.
 */
export function ensureOwnNodeModules(worktreePath: string) {
  const nm = path.join(worktreePath, "node_modules");
  let st;
  try {
    st = lstatSync(nm);
  } catch {
    return false; // absent — bun install creates a real dir
  }
  if (!st.isSymbolicLink()) return false;
  rmSync(nm); // unlinks only the symlink; the primary's real dir is untouched
  mkdirSync(nm);
  return true;
}

/** Printable command output: no ANSI/control characters, no URL userinfo, last 2000 characters. */
function outputDiagnostic(text: unknown) {
  return stripVTControlCharacters(String(text ?? ""))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "")
    .replace(/\/\/[^\s/]*@/gu, "//***@")
    .trim()
    .slice(-2000); // commands print the error at the end
}

/** Suffix for a "… failed" detail: exit status, then the first non-empty of stderr, stdout and message. */
function failureDetail(thrown: unknown) {
  const err = thrown as { stderr?: unknown; stdout?: unknown; message?: unknown; status?: unknown };
  const output = [err.stderr, err.stdout, err.message].map(outputDiagnostic).find(Boolean);
  const exit = typeof err.status === "number" ? ` (exit ${err.status})` : "";
  return `${exit}${output ? `: ${output}` : ""}`;
}

/** Frozen install (matching the present lockfile) in the worktree, after ensuring it owns its node_modules. */
export function installDeps({ worktreePath }: { worktreePath: string }, exec: (bin: string, args: string[], options: object) => unknown = execFileSync) {
  const entry = detectLockfile(worktreePath);
  if (!entry) return Promise.resolve({ ok: false, detail: "no supported lockfile to install from" });
  const [bin, args] = entry.command();
  const label = `${path.basename(bin)} ${args.join(" ")}`;
  try {
    const materialized = ensureOwnNodeModules(worktreePath);
    exec(bin, args, { cwd: worktreePath, env: installEnv(process.env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return Promise.resolve({ ok: true, detail: materialized ? `${label} (materialized own node_modules)` : label });
  } catch (err) {
    return Promise.resolve({ ok: false, detail: `${label} failed${failureDetail(err)}${INSTALL_ENV_HINT}` });
  }
}

export function resolveRunRecipe(worktreePath: string) {
  // The config resolver returns the recipe shape that the orchestrator declares.
  return loadDevLoopConfigStrict({ repoRoot: worktreePath }).then(({ config }) => resolveUiReviewRunRecipe(config) as Recipe | null);
}

/**
 * List pending migrations from the status command output (one per non-blank
 * line) and flag destructive ones by regex. A status command that itself fails
 * is treated as a migration-safety block (fail closed via a synthetic finding).
 *
 * Runs in `runCwd` — the absolute cwd the orchestrator already resolved and
 * validated against the worktree boundary. This seam never re-derives the cwd,
 * so the executed path is exactly the guarded one.
 */
export function inspectMigrations({ recipe: declared, runCwd }: { recipe: MigrateArgs["recipe"]; runCwd: string }) {
  const recipe = declared as Recipe;
  const cwd = runCwd;
  let out;
  try {
    out = runShell(recipe.migrate.statusCommand, cwd);
  } catch (err) {
    // Safety block: cannot verify migrations -> treat as a destructive/blocked case.
    return Promise.resolve({ pending: ["<status-unavailable>"], destructive: [`migration status failed${failureDetail(err)}`], detail: "status command failed" });
  }
  const pending = out.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  const re = new RegExp(recipe.migrate.destructivePattern, "iu");
  const destructive = pending.filter((l) => re.test(l));
  return Promise.resolve({ pending, destructive, detail: `${pending.length} line(s) from status` });
}

export function applyMigrations({ recipe, runCwd }: { recipe: MigrateArgs["recipe"]; runCwd: string }) {
  const cwd = runCwd;
  try {
    runShell((recipe as Recipe).migrate.applyCommand, cwd);
    return Promise.resolve({ ok: true, applied: 1, detail: "apply command ran" });
  } catch (err) {
    return Promise.resolve({ ok: false, applied: 0, detail: `apply failed${failureDetail(err)}` });
  }
}

/** Last `n` lines of a log file ("" when unreadable). */
export function tailLines(file: string, n = 20) {
  return (readOrNull(file) ?? "").trimEnd().split("\n").slice(-n).join("\n");
}

/**
 * Spawn the boot command detached so the app stays up after this CLI exits.
 * stdout+stderr go to boot.log; `exited()` reports the exit once it happened.
 */
export function bootApp({ recipe: declared, runCwd, pr, label = `pr-${pr}` }: { recipe: MigrateArgs["recipe"]; runCwd: string; pr?: number | null; label?: string }) {
  const recipe = declared as Recipe;
  const dir = mkdtempSync(path.join(tmpdir(), `dev-loops-ui-review-${label}-`));
  const logFile = path.join(dir, "boot.log");
  const fd = openSync(logFile, "w");
  let child;
  try {
    child = spawn(recipe.command, { cwd: runCwd, env: gitEnvNoDirOverrides(), shell: true, detached: true, stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let notifyExit: (value: unknown) => void;
  const onExit = new Promise((r) => { notifyExit = r; });
  child.on("exit", (code, signal) => {
    exit = { code, signal };
    notifyExit(exit);
  });
  child.unref();
  return Promise.resolve({ pid: child.pid ?? null, detail: `spawned: ${recipe.command} (log: ${logFile})`, logFile, exited: () => exit, onExit, logTail: () => tailLines(logFile) });
}

/** HTTP(S) readiness probe: resolve true on a 2xx/3xx response, false otherwise. */
export function probe(url: string) {
  return new Promise<boolean>((resolve) => {
    let client;
    try {
      client = new URL(url).protocol === "https:" ? https : http;
    } catch {
      resolve(false);
      return;
    }
    const req = client.get(url, (res) => {
      const ok = typeof res.statusCode === "number" && res.statusCode >= 200 && res.statusCode < 400;
      res.resume();
      resolve(ok);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(5000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

/** Assert the resolved worktree is NOT the primary checkout (fail closed).
 * Exported for a direct regression test of the loop-worktree-namespace allowance. */
export function assertNotPrimary({ worktreePath, repoRoot }: { worktreePath: string; repoRoot: string }) {
  let listOutput = "";
  try {
    listOutput = execFileSync("git", ["worktree", "list"], { cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return { ok: false, message: `git worktree list failed${failureDetail(err)}` };
  }
  const mainWorktreePath = parseMainWorktreePath(listOutput);
  // The loop's own namespace (<repoRoot>/tmp/worktrees/...) is a linked worktree
  // that lives INSIDE the repo root, which the containment check below would
  // reject. Exempt it — but only when it is a GENUINELY LISTED linked worktree
  // (ensureWorktree runs before this guard, so it is registered by now). A plain
  // directory that merely contains `tmp/worktrees/` in its path is NOT exempted,
  // keeping the fail-closed property.
  if (isListedWorktree(worktreePath, parseAllWorktreePaths(listOutput))) {
    return { ok: true, mainWorktreePath };
  }
  if (isMainCheckout(worktreePath, mainWorktreePath)) {
    return { ok: false, message: `${worktreePath} resolves to the primary checkout`, mainWorktreePath };
  }
  return { ok: true, mainWorktreePath };
}

/** Pin the worktree to the PR head via the origin's `refs/pull/<n>/head`.
 *
 * DETACHED on purpose. `ensureWorktree` takes a branch NAME, and git refuses to
 * check out one branch in two worktrees at once — so re-attaching fails exactly
 * when the primary checkout already holds the PR branch, which is the common
 * case right after a `gh pr checkout`. A review never needs a branch, only the
 * commit. Fetching `refs/pull/<n>/head` also covers fork PRs, whose head branch
 * does not exist on origin at all.
 *
 * No `--force`: a checkout that would clobber real modifications fails closed
 * with git's own reason instead of silently discarding someone's work. The
 * gitignored files ensureWorktree provisions (database.yml, node_modules links)
 * do not block a checkout.
 *
 * Exported for direct testing.
 */
export function pinPrHead({ worktreePath, pr }: { worktreePath: string; pr?: number | null }) {
  return pinRemoteRef({ worktreePath, remoteRef: `refs/pull/${pr}/head`, localRef: `refs/dev-loops/pr-${pr}/head` });
}

/** Fetch origin's `remoteRef` into `localRef` and check it out detached. */
export async function pinRemoteRef({ worktreePath, remoteRef, localRef }: { worktreePath: string; remoteRef: string; localRef: string }) {
  const git = (args: string[]) => execFileSync("git", args, { cwd: worktreePath, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
  try {
    git(["fetch", "--quiet", "origin", `+${remoteRef}:${localRef}`]);
  } catch (err) {
    return { ok: false, detail: `git fetch ${remoteRef} failed${failureDetail(err)}` };
  }
  try {
    git(["checkout", "--detach", localRef]);
  } catch (err) {
    return { ok: false, detail: `git checkout --detach ${localRef} failed${failureDetail(err)}` };
  }
  try {
    return { ok: true, sha: git(["rev-parse", "HEAD"]).trim(), detail: `detached at ${localRef} (mirrors ${remoteRef})` };
  } catch (err) {
    return { ok: false, detail: `git rev-parse HEAD failed${failureDetail(err)}` };
  }
}

// ui-review installs only the lock delta itself, so ensure-worktree must not run a full install.
export const ensureWorktreeNoInstall = (a: Parameters<ProvisionSeams["ensureWorktree"]>[0], ensure: (...args: Parameters<typeof ensureWorktree>) => ReturnType<typeof ensureWorktree> = ensureWorktree) =>
  ensure(a as Parameters<typeof ensureWorktree>[0], { installDeps: () => ({ ran: false, ok: true }) }).then((r) => ({ path: r.path, created: r.created, reused: r.reused }));

function operate(options: Args, { stderr }: CommandContext) {
  return provisionAndBoot(
    {
      repoRoot: options.repoRoot,
      pr: options.pr,
      branch: options.branch,
      ackDestructiveMigration: options.ackDestructiveMigration,
    },
    {
      ensureWorktree: ensureWorktreeNoInstall,
      assertNotPrimary,
      pinPrHead,
      detectDepDelta,
      installDeps,
      resolveRunRecipe,
      inspectMigrations,
      applyMigrations,
      bootApp,
      probe,
      log: (msg) => stderr.write(`[ui-review-provision] ${msg}\n`),
    },
  );
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse: parseUiReviewProvisionCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
  outFile: (options) => options.out,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
