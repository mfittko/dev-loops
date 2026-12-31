#!/usr/bin/env node
/**
 * run-gate-validation.mjs — GATE-EXEC-VALIDATION-RESOLUTION producer.
 *
 * The gate preamble runs this round's validation suites ONCE and records the
 * results here, so every per-angle reviewer of the same gate pass reads this
 * artifact instead of independently re-running the same suites (avoiding the
 * redundant token cost). write-gate-context.mjs's `--validation-results
 * <path>` flag threads this artifact's path into the shared briefing prefix
 * so reviewers know where to read it.
 *
 * Each `--suite <name>` MUST be a key of this repo's own package.json
 * `scripts` map — validated BEFORE anything executes. This is a trust
 * boundary: a free-form command string is never accepted, so this CLI can
 * only ever run what the repo's own package.json already declares runnable.
 */
import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { GATE_NAMES, normalizeGate as normalizeGateShared, normalizeHeadSha as normalizeHeadShaShared } from "../github/_gate-names.mts";
import { assertWorktreeAtHead } from "../lib/git-delta.mts";
import { buildValidationResultsPath } from "../github/_gate-artifact-paths.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { viewPr } from "../github/view-pr.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { isInstallableOnHost, parseBunLock, rootWorkspaceDependencyNames } from "../lib/release-bun-lock.mts";
import { classifyValidationCommand } from "@dev-loops/core/loop/validation-classify";
import { verificationCommandSegments } from "@dev-loops/core/loop/bash-command-classify";
import { cliError } from "@dev-loops/core/loop/cli-command";

const OUTPUT_TAIL_CHARS = 4000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const USAGE = `Usage: run-gate-validation.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> --suite <name> [--suite <name>]... [--tmp-root <dir>]
Run this round's validation suites ONCE and record the results in the shared
validation-results artifact (GATE-EXEC-VALIDATION-RESOLUTION) so every per-angle
gate reviewer reads this record instead of re-running the same suites.
Required:
  --repo <owner/name>
  --pr <number>
  --gate <draft_gate|pre_approval_gate|review>
  --head-sha <sha>
  --suite <name>              npm script name to run (repeatable). MUST be a key
                               of this repo's package.json "scripts" map — an
                               unknown name fails closed (exit 1) BEFORE anything
                               runs. Full-repository
                               suites require dev-loops gate resolve-validation.
Optional:
  --tmp-root <path>            Root tmp directory (default: tmp/)

Output (stdout, JSON — the artifact itself):
  { "ok": true, "repo": "...", "pr": 1, "gate": "draft_gate", "headSha": "...",
    "prTitle": "..." | null, "generatedAt": "...", "allPassed": true,
    "suites": [ { "name": "test:scripts", "command": "bun run test:scripts", "exitCode": 0,
                  "outputTail": "...", "outputPath": "tmp/gate-context/.../...log" } ] }
Exit codes:
  0   Success (even when a suite fails — allPassed:false is the signal)
  1   Usage/IO error (bad args, unknown --suite, unwritable artifact dir)
  2   Invalid --jq filter

${JQ_OUTPUT_USAGE}
`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

const normalizeGate = normalizeGateShared;
const normalizeHeadSha = normalizeHeadShaShared;

export interface RunGateValidationOptions extends OutputOptions {
  repo: string;
  pr: number;
  gate: string;
  headSha: string;
  suites: string[];
  tmpRoot: string;
}

export function parseRunGateValidationCliArgs(argv: readonly string[]): RunGateValidationOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "head-sha": { type: "string" },
      suite: { type: "string", multiple: true },
      "tmp-root": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: Partial<RunGateValidationOptions> & Pick<RunGateValidationOptions, "suites" | "tmpRoot"> = {
    repo: undefined,
    pr: undefined,
    gate: undefined,
    headSha: undefined,
    suites: [],
    tmpRoot: "tmp",
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw unknownArgumentError(token.value, parseError, { help: true });
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      // cast: a help call reads no other field.
      return { help: true } as RunGateValidationOptions;
    }
    if (token.name === "repo") {
      const repo = requireTokenValue(token, parseError).trim();
      const parts = repo.split("/");
      if (parts.length !== 2 || parts.some((p) => p.length === 0)) {
        throw parseError(`--repo must be in owner/name format, got: ${JSON.stringify(repo)}`);
      }
      options.repo = repo;
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "gate") {
      const gate = normalizeGate(requireTokenValue(token, parseError));
      if (!gate) throw parseError(`--gate must be one of: ${GATE_NAMES.join(", ")}`);
      options.gate = gate;
      continue;
    }
    if (token.name === "head-sha") {
      const sha = normalizeHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError("--head-sha must be a 7-64 character hex SHA");
      options.headSha = sha;
      continue;
    }
    if (token.name === "suite") {
      const name = requireTokenValue(token, parseError).trim();
      if (name.length === 0) throw parseError("--suite must not be empty/whitespace-only");
      options.suites.push(name);
      continue;
    }
    if (token.name === "tmp-root") {
      options.tmpRoot = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw unknownArgumentError(token.rawName, parseError, { help: true });
  }
  const missing: string[] = (["repo", "pr", "gate", "headSha"] as const).filter((k) => options[k] === undefined);
  if (options.suites.length === 0) missing.push("suite");
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  // cast: the check above refuses a missing field.
  return options as RunGateValidationOptions;
}

/**
 * Trust-boundary guard: every `--suite` name must already be a key of the
 * repo's own `package.json` "scripts" map. Called BEFORE any suite runs, so
 * an unknown name fails closed without executing anything at all.
 * @throws {Error} naming every unknown suite
 */
// A suite name lands verbatim in the per-suite log filename, so beyond being
// a known script it must also be a safe single path segment: no separators, no
// leading dot (covers ".."), nothing outside this conservative set. package.json
// script keys are repo-controlled input, not trusted input.
const SAFE_SUITE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export function validateSuiteNames(suites: readonly string[], scripts: Record<string, string> | null | undefined) {
  const known = new Set(Object.keys(scripts ?? {}));
  const unknown = suites.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown validation suite(s) (not a key of this repo's package.json "scripts" map): ${unknown.join(", ")}. Refusing to execute anything.`,
    );
  }
  const unsafe = suites.filter((name) => !SAFE_SUITE_NAME_RE.test(name));
  if (unsafe.length > 0) {
    throw new Error(
      `Suite name(s) not usable as a log-file path segment (allowed: alphanumerics then [A-Za-z0-9._:-]): ${unsafe.join(", ")}. Refusing to execute anything.`,
    );
  }
}

export function classifyPackageSuites(suites: readonly string[], scripts: Record<string, string>) {
  validateSuiteNames(suites, scripts);
  const commands: string[] = [];
  const visit = (name: string, stack: string[] = []) => {
    if (stack.includes(name)) throw new Error(`Recursive package script: ${[...stack, name].join(" -> ")}`);
    const body = scripts[name];
    if (typeof body !== "string" || !body.trim() || /\$\(|`|[<>|]|(?<!&)&(?!&)/.test(body)) throw new Error(`Cannot classify package script ${name}`);
    commands.push(`bun run ${name}`);
    for (const segment of verificationCommandSegments(body)) {
      const nested = segment.match(/^(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?([A-Za-z0-9][A-Za-z0-9._:-]*)(?:\s+(.+))?$/);
      if (nested) {
        if (nested[2]) throw new Error(`Cannot classify package script ${name}: ${segment}`);
        if (!Object.hasOwn(scripts, nested[1])) throw new Error(`Unknown package script ${nested[1]} referenced by ${name}`);
        visit(nested[1], [...stack, name]);
      } else if (classifyValidationCommand(segment) !== "non-validation" || /^(?:bun|node)\s+(?:scripts\/(?:run-bun-test|docs\/validate-(?:links|rule-ownership|decision-records|changelog-completeness)|github\/lint-workflows|claude\/generate-claude-assets|generate-config-schema)\.m[jt]s|\.\/node_modules\/@playwright\/test\/cli\.js)(?:\s|$)/.test(segment)) {
        commands.push(segment);
      } else {
        throw new Error(`Cannot classify package script ${name}: ${segment}`);
      }
    }
  };
  for (const name of suites) visit(name);
  return classifyValidationCommand(commands.join(" && "));
}

/**
 * Read and parse `<repoRoot>/package.json`, returning its `scripts` map (or
 * `{}` when absent/malformed — an empty map rejects every `--suite` name via
 * {@link validateSuiteNames}, which is the correct fail-closed outcome).
 */
export async function readPackageScripts(repoRoot: string): Promise<Record<string, string>> {
  let raw;
  try {
    raw = await readFile(path.join(repoRoot, "package.json"), "utf8");
  } catch (err: any) {
    throw new Error(`could not read package.json in ${repoRoot}: ${err?.message ?? err}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err: any) {
    throw new Error(`package.json in ${repoRoot} is not valid JSON: ${err?.message ?? err}`);
  }
  return parsed && typeof parsed.scripts === "object" && parsed.scripts !== null ? parsed.scripts : {};
}

// ponytail: a minimal CSI-sequence stripper (ESC '[' ... final-byte), covering
// every color/style code `bun run`/test reporters actually emit. Not a full
// ANSI-sequence grammar (OSC hyperlinks, DCS strings) — upgrade to a real
// ansi-regex dependency if a suite ever emits one of those into its tail.
export function stripAnsi(text: unknown) {
  return String(text).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

interface SuiteRun { name: string; command: string; exitCode: number; output: string }
type SuiteOptions = { repoRoot: string; env: NodeJS.ProcessEnv };

/**
 * Run one package script suite via `bun run <name>` and capture stdout+stderr.
 * Never rejects: a non-zero exit or a spawn failure is reported as a suite
 * result, not thrown, so one suite's failure never aborts the round.
 */
function runSuite(name: string, { repoRoot, env }: SuiteOptions) {
  return new Promise<SuiteRun>((resolve) => {
    execFile(
      "bun",
      ["run", name],
      { cwd: repoRoot, maxBuffer: MAX_BUFFER_BYTES, env },
      (error, stdout, stderr) => {
        let output = `${stdout ?? ""}${stderr ?? ""}`;
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        if (error && output.trim().length === 0) {
          // A spawn-level failure (e.g. Bun itself missing) leaves stdout/stderr
          // empty — surface the error message instead of an unexplained blank log.
          output = error.message ?? String(error);
        }
        resolve({ name, command: `bun run ${name}`, exitCode, output });
      },
    );
  });
}

// Run one suite under a deadline. The suite leads its own process group, so the
// SIGKILL on expiry also reaches grandchildren (no orphans). Rejects with
// `timedOut: true` on expiry.
function runSuiteWithDeadline(name: string, { repoRoot, env }: SuiteOptions, remainingMs: number) {
  return new Promise<SuiteRun>((resolve, reject) => {
    const child = spawn("bun", ["run", name], { cwd: repoRoot, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let spawnError: Error | null = null;
    // cast (`child.pid!`): a failed spawn has no pid, and the kill then throws into the catch.
    const killGroup = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* the group already exited */ } };
    // Termination of the producer also kills the suite group, so it is never orphaned.
    const relays = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
      const relay = () => { killGroup(); cleanup(); process.kill(process.pid, signal); };
      process.on(signal, relay);
      return [signal, relay] as const;
    });
    function cleanup() { for (const [signal, relay] of relays) process.off(signal, relay); }
    const timer = setTimeout(() => {
      killGroup();
      cleanup();
      reject(Object.assign(new Error(`suite ${name} timed out`), { timedOut: true }));
    }, remainingMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output = (output + chunk).slice(-MAX_BUFFER_BYTES); });
    }
    child.on("error", (error) => { spawnError = error; });
    child.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      // cast: the `error` listener sets it, which the narrowing does not see.
      resolve({ name, command: `bun run ${name}`, exitCode: typeof code === "number" ? code : 1, output: output.trim() === "" && spawnError ? (spawnError as Error).message : output });
    });
  });
}

const PR_TITLE_READ_TIMEOUT_MS = 10_000;

// A stalled read maps to null (commit-subject fallback) instead of hanging the
// run. The signal ends the request. A login read or a retry delay still pending
// ends on its own time limit, so the CLI process can exit some seconds later.
// DEVLOOPS_SKIP_PR_TITLE_READ=1 skips the read (hermetic tests).
export async function defaultReadPrTitle(
  { repo, pr }: { repo: string; pr?: number },
  env: NodeJS.ProcessEnv = process.env,
  { read: viewTitle = viewPr, timeoutMs = PR_TITLE_READ_TIMEOUT_MS }: { read?: typeof viewPr; timeoutMs?: number } = {},
) {
  if (env.DEVLOOPS_SKIP_PR_TITLE_READ === "1") return null;
  let timer;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    // cast (`pr!`): without a number the read fails, and the title is null.
    const read = viewTitle({ repo, pr: pr!, fields: "title" }, { env, signal: AbortSignal.timeout(timeoutMs) }).then(({ pr: view }) => view.title).catch(() => null);
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run every named suite once, write each suite's full (ANSI-stripped) output
 * to its own log file beside the validation-results artifact, and build the
 * artifact object. No I/O beyond the per-suite log writes; the caller writes
 * the artifact itself.
 */
export async function buildValidationArtifact(
  { repo, pr, gate, headSha, suites, tmpRoot }: { repo: string; pr?: number; gate?: string; headSha: string; suites: readonly string[]; tmpRoot: string },
  { repoRoot, readPrTitle = defaultReadPrTitle, env = process.env, timeoutMs, logDir }: {
    repoRoot: string;
    readPrTitle?: (target: { repo: string; pr?: number }, env: NodeJS.ProcessEnv) => unknown;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    logDir?: string;
  },
) {
  // `logDir` (repo-relative) replaces the gate-context directory, so a caller without a PR or gate builds no gate path.
  // casts: such a caller passes `logDir`.
  const artifactDir = logDir ?? path.dirname(buildValidationResultsPath({ repo, pr: pr!, gate: gate!, headSha, tmpRoot }));
  const deadline = timeoutMs === undefined ? null : Date.now() + timeoutMs;
  await mkdir(path.resolve(repoRoot, artifactDir), { recursive: true });

  // The changelog validator reads the PR title from DEVLOOPS_PR_TITLE. A failed or
  // empty read leaves it unset so the check falls back to commit subjects (stricter).
  // The suites run in repoRoot, so an inherited git directory variable must not reach them.
  const { DEVLOOPS_PR_TITLE: _inherited, ...baseEnv } = gitEnvNoDirOverrides(env);
  const prTitle = await Promise.resolve(readPrTitle({ repo, pr }, env)).then(
    (t) => (typeof t === "string" && t.trim() !== "" ? t : null),
    () => null,
  );
  const suiteEnv = prTitle === null ? baseEnv : { ...baseEnv, DEVLOOPS_PR_TITLE: prTitle };

  const suiteResults = [];
  for (const name of suites) {
    const remainingMs = deadline === null ? null : deadline - Date.now();
    if (remainingMs !== null && remainingMs <= 0) throw Object.assign(new Error(`suite ${name} timed out`), { timedOut: true });
    const { command, exitCode, output } = remainingMs === null
      ? await runSuite(name, { repoRoot, env: suiteEnv })
      : await runSuiteWithDeadline(name, { repoRoot, env: suiteEnv }, remainingMs);
    const cleaned = stripAnsi(output);
    // ":" is a routine npm-script-key character (assets:check, schema:check)
    // but not a valid filename character on Windows, so it is mapped to "-"
    // in the log filename only; the artifact's `name` field keeps the real
    // suite name. Two keys differing only by ":" vs "-" would share a log
    // file; accepted, since both must already be safe path segments and the
    // artifact entries stay distinct.
    const logName = name.replace(/:/g, "-");
    const outputPath = path.join(artifactDir, logDir ? `${logName}.log` : `${gate}-${headSha}.validation-${logName}.log`);
    await writeFile(path.resolve(repoRoot, outputPath), cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`, "utf8");
    suiteResults.push({
      name,
      command,
      exitCode,
      outputTail: cleaned.slice(-OUTPUT_TAIL_CHARS),
      outputPath,
    });
  }

  return {
    ok: true,
    repo,
    pr,
    gate,
    headSha,
    prTitle,
    generatedAt: new Date().toISOString(),
    allPassed: suiteResults.every((s) => s.exitCode === 0),
    // Stamp dependency state relative to the authoritative lockfile: a worktree
    // whose installed deps do not match the lockfile is validated against
    // stale deps, so the artifact records the
    // delta instead of blessing it. Non-blocking (does not flip allPassed) — it
    // is a trust signal for consumers of the artifact, not a hard gate failure.
    depState: await resolveDepState(repoRoot),
    suites: suiteResults,
  };
}

async function readBunStoreManifest(repoRoot: string, packageName: string, version: string) {
  const storeRoot = path.join(repoRoot, "node_modules", ".bun");
  const exact = `${packageName.replace("/", "+")}@${version}`;
  // Bun appends "+<peer-hash>" to the store dir when the package has peers; sorted for a deterministic pick.
  const dirs = (await readdir(storeRoot)).filter((d) => d === exact || d.startsWith(`${exact}+`)).sort();
  for (const dir of dirs) {
    const raw = await readFile(path.join(storeRoot, dir, "node_modules", packageName, "package.json"), "utf8").catch(() => null);
    if (raw !== null) return raw;
  }
  throw new Error("bun store entry not found");
}

/**
 * Compare the authoritative dependency lock against the installed tree.
 * Bun lock entries are checked against installed package manifests;
 * npm's package-lock is checked against its installed hidden lock snapshot.
 * A mismatch means the validation
 * suites ran against stale deps — stamped, not blocking, so gate consumers can
 * distrust a stale run without a stale run itself failing the gate.
 *
 * npm's hidden lockfile (`node_modules/.package-lock.json`) is NEVER byte-
 * identical to the committed `package-lock.json` (it omits the root package
 * entry `packages[""]` and install-time metadata), so the comparison must be
 * structure-aware: the non-root dependency tree is compared by
 * `node_modules/<path>` key + `version`. A package present in the lock but
 * missing or version-differing in the installed snapshot means the installed
 * deps are stale relative to the lock. Cross-platform pure optional packages
 * (os/cpu-gated to a non-host platform) are not installed on this host, so they
 * are excluded from the comparison to avoid false "stale" stamps on a synced
 * tree.
 *
 * The bun.lock path reports the repoRoot's OWN install only: a linked worktree
 * must not borrow the main checkout's (possibly stale) `node_modules`.
 * The package-lock path likewise reads only repoRoot's own `node_modules/.package-lock.json`.
 *
 * `repoRoot` is the absolute path to the repo (main checkout or worktree).
 */
async function resolveDepState(repoRoot: string) {
  const bunLockPath = path.join(repoRoot, "bun.lock");
  const bunLockRaw = await readFile(bunLockPath, "utf8").catch(() => null);
  if (bunLockRaw !== null) {
    // lstat: a node_modules symlink (e.g. to the main checkout) is not the worktree's own install.
    const ownModules = await lstat(path.join(repoRoot, "node_modules")).catch(() => null);
    if (!ownModules?.isDirectory()) {
      return { status: "stale", detail: "node_modules absent in repoRoot (ancestor installs are not used) — run bun install --frozen-lockfile in this worktree" };
    }
    let lock;
    try {
      lock = parseBunLock(bunLockRaw);
    } catch {
      return { status: "stale", detail: "bun.lock unparseable — cannot verify installed deps" };
    }
    // Root dependencies must be linked at node_modules/<name>; a store-only copy is not importable.
    // ponytail: transitive store reachability is not checked.
    const rootDeps = rootWorkspaceDependencyNames(lock);
    const missing = [];
    const mismatched = [];
    let checked = 0;
    for (const [lockKey, entry] of Object.entries(lock.packages ?? {})) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
      const metadata = typeof entry[2] === "object" && entry[2] !== null ? entry[2] : {};
      if (!isInstallableOnHost(metadata)) continue;
      const identity = entry[0];
      const versionSeparator = identity.lastIndexOf("@");
      const packageName = identity.slice(0, versionSeparator);
      let expectedVersion: string | undefined = identity.slice(versionSeparator + 1);
      if (expectedVersion.startsWith("workspace:")) {
        expectedVersion = lock.workspaces?.[expectedVersion.slice("workspace:".length)]?.version;
      }
      if (!packageName || !expectedVersion) continue;
      const isRootDep = rootDeps.has(lockKey);
      const parentKey = isRootDep || lockKey === packageName ? null : lockKey.slice(0, -(packageName.length + 1));
      const relativeManifestPath = parentKey
        ? path.join(parentKey, "node_modules", packageName, "package.json")
        : path.join(isRootDep ? lockKey : packageName, "package.json");
      // Bun's isolated linker keeps transitive packages under node_modules/.bun/node_modules and per-version dirs.
      const installedRaw = await readFile(path.join(repoRoot, "node_modules", relativeManifestPath), "utf8")
        .catch(() => (isRootDep ? null : readFile(path.join(repoRoot, "node_modules", ".bun", "node_modules", relativeManifestPath), "utf8")))
        // cast (`expectedVersion!`): the check above skips a missing version.
        .catch(() => (isRootDep ? null : readBunStoreManifest(repoRoot, packageName, expectedVersion!)))
        .catch(() => null);
      if (installedRaw === null) {
        missing.push(lockKey);
        continue;
      }
      checked += 1;
      let installedVersion;
      try {
        installedVersion = JSON.parse(installedRaw).version;
      } catch {
        mismatched.push(`${lockKey} (unparseable manifest)`);
        continue;
      }
      if (installedVersion !== expectedVersion) mismatched.push(`${lockKey} (${installedVersion ?? "missing"} != ${expectedVersion})`);
    }
    if (missing.length === 0 && mismatched.length === 0 && checked > 0) {
      return { status: "synced", detail: `installed deps match bun.lock (${checked} packages)` };
    }
    const parts = [];
    if (missing.length > 0) parts.push(`${missing.length} missing [${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}]`);
    if (mismatched.length > 0) parts.push(`${mismatched.length} version-mismatched [${mismatched.slice(0, 5).join(", ")}${mismatched.length > 5 ? ", …" : ""}]`);
    if (checked === 0) parts.push("no installed package manifests verified");
    return { status: "stale", detail: `installed deps diverge from bun.lock: ${parts.join(", ")}` };
  }
  const lockRaw = await readFile(path.join(repoRoot, "package-lock.json"), "utf8").catch(() => null);
  if (lockRaw === null) {
    return { status: "n-a", detail: "no package-lock.json at repo root" };
  }
  const installedRaw = await readFile(path.join(repoRoot, "node_modules", ".package-lock.json"), "utf8").catch(() => null);
  if (installedRaw === null) {
    return { status: "stale", detail: "node_modules/.package-lock.json absent in this worktree (ancestor installs are not used) — installed deps not materialized (npm ci/install not run)" };
  }
  let lock;
  let installed;
  try {
    lock = JSON.parse(lockRaw);
  } catch {
    return { status: "n-a", detail: "package-lock.json unparseable" };
  }
  try {
    installed = JSON.parse(installedRaw);
  } catch {
    return { status: "stale", detail: `node_modules/.package-lock.json unparseable — cannot verify installed deps` };
  }
  const expected: Record<string, any> = lock.packages ?? {};
  const have = installed.packages ?? {};
  const missing = [];
  const mismatched = [];
  for (const [key, val] of Object.entries(expected)) {
    if (key === "") continue; // root package — absent from the installed hidden lock
    if (typeof val !== "object" || val === null) continue;
    if (!isInstallableOnHost(val)) continue; // non-host os/cpu-gated optional — never installed
    const installedEntry = have[key];
    if (!installedEntry) {
      missing.push(key);
      continue;
    }
    if (installedEntry.version !== val.version) mismatched.push(key);
  }
  if (missing.length === 0 && mismatched.length === 0) {
    const installedCount = Object.keys(have).filter((k) => k !== "").length;
    return { status: "synced", detail: `installed deps match package-lock.json (${installedCount} packages)` };
  }
  const parts = [];
  if (missing.length) parts.push(`${missing.length} missing package(s)`);
  if (mismatched.length) parts.push(`${mismatched.length} version-mismatched package(s)`);
  return { status: "stale", detail: `installed deps diverge from package-lock.json: ${parts.join(", ")}` };
}

async function runValidation(options: RunGateValidationOptions, { cwd: repoRoot = process.cwd() }: CommandContext) {
  // The artifact stamps --head-sha as the reviewers' only integrity handle, so
  // the suites must provably run in a tree checked out at that head; a stale
  // cwd would otherwise validate a different tree under this head's stamp.
  assertWorktreeAtHead(options.headSha, { repoRoot });
  const scripts = await readPackageScripts(repoRoot);
  if (classifyPackageSuites(options.suites, scripts) === "full-repository") {
    throw cliError("Full-repository validation must run through `dev-loops gate resolve-validation`");
  }

  const artifact = await buildValidationArtifact(
    { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, suites: options.suites, tmpRoot: options.tmpRoot },
    { repoRoot },
  );

  const artifactPath = buildValidationResultsPath({
    repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot,
  });
  await writeFile(path.resolve(repoRoot, artifactPath), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
  return artifact;
}

const SHELL: CommandShell<RunGateValidationOptions, Awaited<ReturnType<typeof runValidation>>> = {
  usage: `${USAGE}\n`,
  parse: parseRunGateValidationCliArgs,
  operate: runValidation,
  formatArgumentError: (error) => formatCliError(error, { usage: USAGE }),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
