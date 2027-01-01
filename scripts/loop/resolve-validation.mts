#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ValidationConfig, chooseConfigFile, readDevloopsFile, resolveValidationConfig } from "@dev-loops/core/config";
import { resolveTargetedValidation, selectAutoValidation } from "@dev-loops/core/loop/validation-classify";
import { LOOP_DERIVED_CI_CHECK_NAMES, deriveLoopCiStatusFromRollup, partitionEntriesByCheckName } from "@dev-loops/core/loop/copilot-ci-status";

import { parsePrNumber, shellQuote } from "../_cli-primitives.mts";
import { readCountedRollup } from "../github/observe-head-ci.mts";
import { commandEnv } from "./_worktree-deps.mts";
import { isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { LIFECYCLE_GATES, normalizeGate, normalizeHeadSha } from "../github/_gate-names.mts";
import { readPrRollup } from "@dev-loops/core/github/ci-reads";
import { buildValidationResultsPath } from "../github/_gate-artifact-paths.mts";
import { JQ_OUTPUT_USAGE, preflightFieldsSpec, preflightJqFilter, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { buildValidationArtifact, classifyPackageSuites, defaultReadPrTitle, parseRunGateValidationCliArgs, readPackageScripts, stripAnsi } from "./run-gate-validation.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { staleBaseReason } from "./pre-write-remote-freshness-guard.mts";
import { readDefaultBranchConfig } from "./standing-authorization.mts";

const USAGE = `Usage: dev-loops gate resolve-validation --profile <auto|targeted|full-repository> --repo <owner/name> --pr <number> --gate <gate> --head-sha <full SHA> [--suite <script>]... [--tmp-root <dir>] [--base <branch>]\nTargeted profile requires at least one explicit --suite. Profile auto selects the profile and suites from the changed paths and takes no --suite.\n--base names the PR base: the stale-base check and the changed-path diff use origin/<branch>. Without it they use origin/HEAD.\nA broken settings file exits 1.\n${JQ_OUTPUT_USAGE}`;

interface Request {
  repo: string;
  pr: number;
  gate: string;
  headSha: string;
  suites: string[];
  tmpRoot: string;
  profile: string;
  base?: string;
}

type Validation = ReturnType<typeof resolveValidationConfig>;

interface Artifact {
  ok: boolean;
  status?: string;
  allPassed: boolean;
  warning?: string;
  currentHeadCi?: string;
  [key: string]: unknown;
}

interface Seams {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  readCi?: typeof defaultReadCi;
  readPrTitle?: typeof defaultReadPrTitle;
}

function removeParseFailedArtifact(argv: string[]) {
  const identity: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--(repo|pr|gate|head-sha|tmp-root)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    const name = match[1];
    identity[name] = match[2] ?? argv[++i];
  }
  if (!["repo", "pr", "gate", "head-sha"].every((name) => identity[name])) return;
  try {
    const artifactPath = buildValidationResultsPath({
      repo: identity.repo.trim(), pr: parsePrNumber(identity.pr), gate: normalizeGate(identity.gate) as string,
      headSha: normalizeHeadSha(identity["head-sha"]), tmpRoot: identity["tmp-root"]?.trim() ?? "tmp",
    });
    const repoRoot = resolveRepoRoot(process.cwd());
    const absolutePath = path.resolve(repoRoot, artifactPath);
    const relativePath = path.relative(repoRoot, absolutePath);
    if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) return;
    const realRelativePath = path.relative(realpathSync(repoRoot), realpathSync(path.dirname(absolutePath)));
    if (realRelativePath === ".." || realRelativePath.startsWith(`..${path.sep}`) || path.isAbsolute(realRelativePath)) return;
    rmSync(absolutePath, { force: true });
  } catch { /* Invalid identity has no trustworthy keyed artifact to remove. */ }
}

export function parseResolveValidationArgs(argv: string[]): Partial<Request> & OutputOptions & { help?: boolean } {
  const args = [...argv];
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  const indices = args.flatMap((arg, index) => arg === "--profile" || arg.startsWith("--profile=") ? [index] : []);
  const inline = indices.length === 1 && args[indices[0]].startsWith("--profile=");
  const profile = inline ? args[indices[0]].slice("--profile=".length) : args[indices[0] + 1];
  if (indices.length !== 1 || !profile) throw new Error("exactly one --profile is required");
  if (!["targeted", "full-repository", "auto"].includes(profile)) throw new Error("--profile must be targeted, full-repository or auto");
  args.splice(indices[0], inline ? 1 : 2);
  const baseIndices = args.flatMap((arg, index) => arg === "--base" || arg.startsWith("--base=") ? [index] : []);
  let base;
  if (baseIndices.length > 0) {
    const inlineBase = args[baseIndices[0]].startsWith("--base=");
    base = normalizeBaseBranch(inlineBase ? args[baseIndices[0]].slice("--base=".length) : args[baseIndices[0] + 1]);
    if (baseIndices.length !== 1 || !isBranchName(base, { allowSlash: true })) throw new Error("--base takes one branch name");
    args.splice(baseIndices[0], inlineBase ? 1 : 2);
  }
  const hasSuite = args.some((arg) => arg === "--suite" || arg.startsWith("--suite="));
  if (profile === "auto" && hasSuite) throw new Error("--profile auto takes no --suite: the resolver selects the suites");
  if (profile === "targeted" && !hasSuite) throw new Error("targeted profile requires an explicit --suite");
  // The verify suite is a placeholder for auto; the resolver replaces it with the selection.
  if (profile !== "targeted" && !hasSuite) args.push("--suite", "verify");
  const options = parseRunGateValidationCliArgs(args);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.headSha)) throw new Error("--head-sha must be a full 40- or 64-character SHA");
  if (profile === "full-repository" && options.suites.join(",") !== "verify") {
    throw new Error("full-repository profile requires the single verify suite");
  }
  return { ...options, profile, ...(base ? { base } : {}) };
}

// The PR's head and counted status rollup, for ci-only mode (ADR 0137) and local-mode `currentHeadCi`. All reads share
// one time limit. A hung read rejects: ci-only resolves typed incomplete; local reads once more, then omits `currentHeadCi`.
export async function defaultReadCi({ repo, pr, headSha }: { repo: string; pr: number; headSha: string }, { read = readPrRollup, timeoutMs = 10_000 } = {}) {
  let timer;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`reading the PR CI status timed out after ${timeoutMs}ms`)), timeoutMs); });
  const signal = AbortSignal.timeout(timeoutMs);
  // The live head, which a moved head must report (`rollup` is null then), and the failure that a failed PR read keeps.
  let liveHead = "";
  let failure: unknown;
  const capture: typeof readPrRollup = async (target, runtime) => {
    try {
      const answer = await read(target, runtime);
      liveHead = answer.pr.headRefOid;
      return answer;
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  try {
    const { rollup } = await Promise.race([readCountedRollup({ repo, pr, headSha }, { env: process.env, signal, read: capture }), timeout]);
    if (failure) throw failure;
    return { headSha: liveHead, rollup };
  } finally {
    clearTimeout(timer);
  }
}

const validationIssues = (error: { issues: { path: PropertyKey[]; message: string }[] }) => error.issues.map((issue) => `${["validation", ...issue.path].map(String).join(".")}: ${issue.message}`).join("; ");

// The validation block as the default branch declares it (ADR 0137): the only
// trusted source of the command, mode and paths. The base is `origin/HEAD`, as
// `readDefaultBranchConfig` reads it, never the checkout's `workflow.baseBranch`
// (a PR could point that at its own branch). A default branch with no `.devloops`
// family file is an absent block, so the `ci-only` default applies. Returns the
// resolved block or a refusal reason.
export function readBaseValidation(repoRoot: string) {
  const base = readDefaultBranchConfig({ repoRoot });
  if (!base.ok && !base.noConfigFile) {
    const unread = "so that .devloops of the default branch can be read";
    const repair = base.state === "malformed" ? `fix the file on ${base.defaultBranch}, run \`git fetch origin\``
      : base.state === "default_branch_unresolved" ? `run \`git remote set-head origin --auto\` ${unread}`
        : base.state === "fetch_failed" ? `make \`git fetch origin ${base.defaultBranch}\` succeed ${unread}`
          : `run \`git fetch origin\` ${unread}`;
    return { reason: `cannot read the base branch validation config: ${base.detail}; ${repair}, then run the command again`, state: base.state };
  }
  const parsed = ValidationConfig.optional().safeParse(base.ok ? (base.parsed as { validation?: unknown }).validation : undefined);
  if (!parsed.success) {
    // Only a read file fails: an absent block parses.
    const { sourceName, defaultBranch } = base as { sourceName?: string; defaultBranch?: string | null };
    return { reason: `base branch validation config is malformed: ${sourceName} on ${defaultBranch}: ${validationIssues(parsed.error)}; fix the file on ${defaultBranch}, run \`git fetch origin\`, then run the command again` };
  }
  // `absent`: no validation key, or a block with no keys.
  const absent = parsed.data === undefined || Object.keys(parsed.data).length === 0;
  return { validation: resolveValidationConfig({ validation: parsed.data }), absent };
}

// SKIPPED and NEUTRAL count as success in the shared rollup status, but a rollup with no SUCCESS entry ran no suite.
const ranSuite = (entries: { conclusion?: unknown; state?: unknown }[]) => entries.some((entry) => String(entry?.conclusion ?? "").toUpperCase() === "SUCCESS" || String(entry?.state ?? "").toUpperCase() === "SUCCESS");

// True only for green CI at `headSha`. A failed or timed-out read is retried once; an unreadable CI is not green.
async function hasGreenHeadCi({ repo, pr, headSha }: Request, readCi: typeof defaultReadCi) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ci = await readCi({ repo, pr, headSha });
      return ci.headSha?.toLowerCase() === headSha
        && deriveLoopCiStatusFromRollup(ci.rollup).status === "success"
        && ranSuite(partitionEntriesByCheckName(ci.rollup, LOOP_DERIVED_CI_CHECK_NAMES).rest);
    } catch { /* Read once more. */ }
  }
  return false;
}

const NOT_CONFIGURED_WARNING = "validation not performed: no validation is configured and the PR head has no CI checks. Set validation.mode: local in .devloops (with validation.fullCommand when needed) to run validation locally, or configure CI for the default ci-only mode.";

// The checkout's own `.devloops` family file (loader order, first existing file
// wins), so both sides of the comparison read the same layer: the merged loader
// config also carries `.pi/dev-loop/defaults.*`, which the base side never sees.
export function readCheckoutValidation(repoRoot: string) {
  let raw;
  try {
    raw = readDevloopsFile(repoRoot)?.validation;
  } catch (error) { return { reason: `checkout settings do not parse: ${(error as Error).message}` }; }
  const parsed = ValidationConfig.optional().safeParse(raw);
  if (!parsed.success) return { reason: `checkout validation config is malformed: ${chooseConfigFile(path.join(repoRoot, ".devloops"))}: ${validationIssues(parsed.error)}; Fix or remove the named settings file, then run the command again.` };
  return { validation: resolveValidationConfig({ validation: parsed.data }) };
}

// GATE-EXEC-VALIDATION-RESOLUTION: `paths` is never executed by the gate, so a difference in `paths`
// alone is admitted. Any other difference refuses. Execution reads only the base block, and a targeted
// request's suites are replaced by the suites the base paths select in `resolveValidation`.
export function validationDifferenceRefusal(checkout: Validation, base: Validation) {
  const { paths: _checkoutPaths, ...checkoutRest } = checkout;
  const { paths: _basePaths, ...baseRest } = base;
  if (JSON.stringify(checkoutRest) === JSON.stringify(baseRest)) return null;
  return "validation config differs from the base branch config, which is read from the default branch (origin/HEAD): a config-source change needs review before validation runs";
}

interface PathSelection {
  profile: string;
  gateSuites: string[];
}

// Chooses the run from facts the caller read. Without `selected` the request's own profile and suites apply.
// A selection of full-repository validation or of no gate suite runs the full-repository profile; a PR cannot narrow it.
function selectValidationRun(request: Request, { mode, fullCommand, hasPackageJson, selected, scripts }: { mode: Validation["mode"]; fullCommand: Validation["fullCommand"]; hasPackageJson: boolean; selected?: PathSelection; scripts: Record<string, string> }) {
  let run = request;
  if (selected) {
    // Under auto, local mode with package.json selects targeted only when the gate suites classify as targeted; a throw (suite missing from package.json) counts as not targeted.
    let suitesTargeted = true;
    if (request.profile === "auto" && mode === "local" && hasPackageJson) {
      try { suitesTargeted = classifyPackageSuites(selected.gateSuites, scripts) === "targeted"; } catch { suitesTargeted = false; }
    }
    run = selected.profile === "targeted" && selected.gateSuites.length > 0 && suitesTargeted ? { ...request, profile: "targeted", suites: selected.gateSuites } : { ...request, profile: "full-repository", suites: ["verify"] };
  }
  // A declared command also serves a targeted request in a repo without package.json.
  const command = mode === "local" && (run.profile === "full-repository" || !hasPackageJson) ? fullCommand : undefined;
  return { run, command };
}

// Run the declared full command (the base branch's `validation.fullCommand`,
// never PR content) through `sh -c` and shape its result like a package suite.
function runDeclaredFullCommand(command: string, { repo, pr, gate, headSha, tmpRoot }: Request, { repoRoot, env }: { repoRoot: string; env: NodeJS.ProcessEnv }) {
  return new Promise<Artifact>((resolve, reject) => {
    execFile("sh", ["-c", command], { cwd: repoRoot, env: commandEnv(env), maxBuffer: 64 * 1024 * 1024 }, async (error, stdout, stderr) => {
      try {
        const output = stripAnsi(`${stdout ?? ""}${stderr ?? ""}` || (error?.message ?? ""));
        const exitCode = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        const artifactDir = path.dirname(buildValidationResultsPath({ repo, pr, gate, headSha, tmpRoot }));
        const outputPath = path.join(artifactDir, `${gate}-${headSha}.validation-full.log`);
        await mkdir(path.resolve(repoRoot, artifactDir), { recursive: true });
        await writeFile(path.resolve(repoRoot, outputPath), output.endsWith("\n") ? output : `${output}\n`, "utf8");
        resolve({
          ok: true, repo, pr, gate, headSha, generatedAt: new Date().toISOString(), allPassed: exitCode === 0,
          suites: [{ name: "full", command, exitCode, outputTail: output.slice(-4000), outputPath }],
        });
      } catch (writeError) { reject(writeError); }
    });
  });
}

export async function resolveValidation(options: Request, { repoRoot = resolveRepoRoot(process.cwd()), env = process.env, readCi = defaultReadCi, readPrTitle = defaultReadPrTitle }: Seams = {}) {
  const artifactPath = path.resolve(repoRoot, buildValidationResultsPath(options));
  // An incomplete outcome replaces any earlier same-head evidence with a typed
  // incomplete record, so the verdict writer sees that the round resolved its
  // validation and every reader sees `allPassed: false`. The old file goes
  // first: a failed write leaves the artifact absent, never a stale pass.
  // A tree whose HEAD is not the requested head gets no artifact at all: the
  // run is in the wrong checkout, so the verdict writer must see it as absent.
  const incomplete = async (reason: string, { writeArtifact = true, recovery }: { writeArtifact?: boolean; recovery?: string } = {}) => {
    await rm(artifactPath, { force: true });
    if (!writeArtifact) {
      return { ok: false, status: "incomplete", allPassed: false, profile: options.profile, headSha: options.headSha, toolchain: null, reason, recovery };
    }
    const artifact = {
      ok: false, status: "incomplete", allPassed: false,
      repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha,
      profile: options.profile, reason, generatedAt: new Date().toISOString(), suites: [],
    };
    await mkdir(path.dirname(artifactPath), { recursive: true });
    await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    return { ok: false, status: "incomplete", allPassed: false, profile: options.profile, headSha: options.headSha, toolchain: null, reason, recovery, artifactPath: buildValidationResultsPath(options) };
  };
  // An exception writes a typed artifact only when the head check confirmed
  // the requested head and a re-check at the throw still confirms it: a suite
  // may have moved HEAD before a later step threw.
  const gitEnv = gitEnvNoDirOverrides(env);
  const readHead = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"] }).trim().toLowerCase();
  let headConfirmed = false;
  try {
    const currentTreeProblem = () => {
      headConfirmed = false;
      const actualHead = readHead();
      headConfirmed = actualHead === options.headSha;
      if (!headConfirmed) return { reason: `worktree HEAD ${actualHead} differs from requested head`, writeArtifact: false };
      // Untracked .pi/agents is generated at provision time (decision record 0173), not a tree change.
      // Tracked changes under it still count as dirt.
      const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repoRoot, encoding: "utf8", env: gitEnv })
        .split("\n").filter((l) => l && !l.startsWith("?? .pi/agents/")).join("\n").trim();
      return dirty ? { reason: "validation requires a clean worktree at the requested head", writeArtifact: true } : null;
    };
    const beforeProblem = currentTreeProblem();
    if (beforeProblem) return incomplete(beforeProblem.reason, beforeProblem);
    const recoveryCommand = () => {
      const suites = options.profile === "targeted" ? options.suites.flatMap((s) => ["--suite", s]) : [];
      const argv = ["--profile", options.profile, "--repo", options.repo, "--pr", options.pr, "--gate", options.gate, "--head-sha", options.headSha, ...(options.base ? ["--base", options.base] : []), ...suites, ...(options.tmpRoot !== "tmp" ? ["--tmp-root", options.tmpRoot] : [])];
      return ["dev-loops-run", "--repo-root", repoRoot, "cli/index.mjs", "gate", "resolve-validation", ...argv].map(shellQuote).join(" ");
    };
    // A draft_gate round runs at a stale head; only pre_approval_gate needs the current base.
    if (options.gate !== "draft_gate") {
      const stale = await staleBaseReason({ base: options.base, head: options.headSha, cwd: repoRoot, env });
      if (stale) return incomplete(stale);
    }
    const checkout = readCheckoutValidation(repoRoot);
    if (checkout.reason) return incomplete(checkout.reason);
    const base = readBaseValidation(repoRoot);
    if (base.state === "fetch_failed") return incomplete(`trusted_base_fetch_failed: ${base.reason}`, { recovery: recoveryCommand() });
    if (base.reason) return incomplete(base.reason);
    // casts: each reader returns a block when it returns no reason.
    const own = checkout.validation as Validation;
    const trusted = base.validation as Validation;
    // A PR that edits its own validation block never runs what it declared.
    const refusal = validationDifferenceRefusal(own, trusted);
    if (refusal) {
      // GATE-EXEC-BASE-REFRESH: a stale draft_gate head can differ from the base block because the base moved on or because the PR edited it; the reason names both.
      const staleDraft = options.gate === "draft_gate" ? await staleBaseReason({ base: options.base, head: options.headSha, cwd: repoRoot, env }) : null;
      return incomplete(staleDraft ? `${refusal} The head is also stale: ${staleDraft}` : refusal);
    }
    const { mode, fullCommand } = trusted;
    // GATE-EXEC-VALIDATION-RESOLUTION: an admitted paths-only difference must not let checkout `paths` choose the suites.
    // The base paths select the suites for the PR's changed paths.
    const hasPackageJson = existsSync(path.join(repoRoot, "package.json"));
    let selected: PathSelection | undefined;
    // `--profile auto` always selects from the changed paths, in every mode (ADR 0165).
    const auto = options.profile === "auto";
    if (auto || (mode === "local" && options.profile === "targeted" && hasPackageJson && JSON.stringify(own.paths) !== JSON.stringify(trusted.paths))) {
      const diffBase = options.base ? `refs/remotes/origin/${options.base}` : "origin/HEAD";
      const diff = (...extra: string[]) => execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", ...extra, `${diffBase}...${options.headSha}`], { cwd: repoRoot, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).split("\0").filter(Boolean).sort();
      try {
        const changed = diff();
        // Under auto a deleted path (a rename counts as one under --no-renames) selects full-repository validation (ADR 0165); the explicit-targeted path keeps its behavior.
        selected = auto
          ? selectAutoValidation({ changedPaths: changed, deletedPaths: diff("--diff-filter=D"), validationPaths: trusted.paths ?? [] })
          : resolveTargetedValidation(changed, trusted.paths ?? []);
      } catch (error) {
        // ADR 0165: auto falls back to full validation when the diff is unresolvable (no origin/HEAD, no merge base).
        if (!auto) throw error;
        selected = { profile: "full-repository", gateSuites: [] };
      }
    }
    // An unreadable package.json yields no scripts, so no selected suite classifies as targeted.
    const packageScripts = selected && hasPackageJson ? await readPackageScripts(repoRoot).catch(() => ({})) : {};
    const { run: runOptions, command: declared } = selectValidationRun(options, { mode, fullCommand, hasPackageJson, selected, scripts: packageScripts });
    let pinned = null;
    let artifact!: Artifact;
    if (mode === "ci-only") {
      // ADR 0137: current-head CI is the only validation authority for every profile; no local suite runs.
      const ci = await readCi({ repo: options.repo, pr: options.pr, headSha: options.headSha });
      const ciStatus = ci.headSha?.toLowerCase() === options.headSha ? deriveLoopCiStatusFromRollup(ci.rollup).status : "wrong-head";
      if (ciStatus === "wrong-head") return incomplete(`PR head ${ci.headSha} differs from requested head`);
      // An absent base block with no CI check beyond the loop-derived ones is an unconfigured repo: validation was not performed, which is not a pass.
      const rest = partitionEntriesByCheckName(ci.rollup, LOOP_DERIVED_CI_CHECK_NAMES).rest;
      if (base.absent && Array.isArray(ci.rollup) && rest.length === 0) {
        artifact = { ok: true, status: "not_configured", allPassed: false, warning: NOT_CONFIGURED_WARNING, repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, profile: runOptions.profile, generatedAt: new Date().toISOString(), suites: [] };
      } else {
        if (ciStatus !== "success" && ciStatus !== "failure") return incomplete(`current-head CI is ${ciStatus}`);
        if (ciStatus === "success" && !ranSuite(rest)) return incomplete("current-head CI ran no checks");
        artifact = { ok: ciStatus === "success", status: ciStatus === "success" ? "complete" : "failed", allPassed: ciStatus === "success", ...(ciStatus === "success" ? { authority: "ci-authoritative" } : { reason: "current-head CI is failure" }), repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, profile: runOptions.profile, generatedAt: new Date().toISOString(), suites: [] };
      }
    } else if (declared) {
      artifact = { ...await runDeclaredFullCommand(declared, runOptions, { repoRoot, env }), profile: runOptions.profile };
    } else {
      const packageJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
      pinned = packageJson.packageManager;
      if (!/^bun@\d+\.\d+\.\d+$/.test(pinned ?? "")) return incomplete("packageManager does not pin an exact Bun version");
      const installed = execFileSync("bun", ["--version"], { cwd: repoRoot, encoding: "utf8", env }).trim();
      if (`bun@${installed}` !== pinned) return incomplete(`installed bun@${installed} differs from ${pinned}`);
      const scripts = await readPackageScripts(repoRoot);
      const classification = classifyPackageSuites(runOptions.suites, scripts);
      if (runOptions.profile === "targeted" && classification === "full-repository") return incomplete("targeted profile cannot run full-repository validation");
      if (runOptions.profile === "targeted" && classification !== "targeted") return incomplete("targeted profile requires a validation suite");
      if (runOptions.profile === "full-repository" && classification !== "full-repository") return incomplete("verify script is not classified as full-repository validation");
      // Reuse another lifecycle gate's passing artifact for the same head, profile, toolchain and suites.
      // The suites consume the PR title (DEVLOOPS_PR_TITLE), so the title is part of the match key; an unreadable title never reuses.
      // ponytail: reused suites keep the source gate's outputPath log; a rerun of that gate at the same head may overwrite it.
      const currentTitle = await Promise.resolve(readPrTitle({ repo: options.repo, pr: options.pr }, env)).then((t) => (typeof t === "string" && t.trim() !== "" ? t : null), () => null);
      for (const gate of currentTitle !== null && LIFECYCLE_GATES.includes(options.gate) ? LIFECYCLE_GATES.filter((g) => g !== options.gate) : []) {
        try {
          const prior = JSON.parse(await readFile(path.resolve(repoRoot, buildValidationResultsPath({ ...options, gate })), "utf8"));
          if (prior.ok === true && prior.allPassed === true
            && prior.repo === options.repo && prior.pr === options.pr && String(prior.headSha).toLowerCase() === options.headSha
            && prior.profile === runOptions.profile && prior.toolchain === pinned && prior.prTitle === currentTitle
            && JSON.stringify(prior.suites.map((s: { name: string }) => s.name)) === JSON.stringify(runOptions.suites)
            && prior.suites.every((s: { exitCode: number }) => s.exitCode === 0)) {
            artifact = { ...prior, gate: options.gate, generatedAt: new Date().toISOString(), reusedFrom: prior.reusedFrom ?? gate };
            break;
          }
        } catch { /* An unreadable or malformed prior artifact is never reused. */ }
      }
      artifact ??= { ...await buildValidationArtifact(runOptions, { repoRoot, readPrTitle }), profile: runOptions.profile, toolchain: pinned };
    }
    if (mode !== "ci-only") {
      // `currentHeadCi` comes from this call only: a reused artifact's value is dropped. It never changes the local result.
      delete artifact.currentHeadCi;
      if (options.gate === "pre_approval_gate" && await hasGreenHeadCi(options, readCi)) artifact.currentHeadCi = "success";
    }
    const afterProblem = currentTreeProblem();
    if (afterProblem) return incomplete(`validation changed the worktree: ${afterProblem.reason}`, afterProblem);
    await mkdir(path.dirname(artifactPath), { recursive: true });
    // An unchanged outcome keeps the file byte-identical (GATE-EXEC-VALIDATION-RESOLUTION): a new
    // `generatedAt` would change the briefing prefix hash and retire a body-only rerun.
    const sameOutcome = (a: Artifact, b: Artifact) => JSON.stringify({ ...a, generatedAt: 0 }) === JSON.stringify({ ...b, generatedAt: 0 });
    let kept;
    try { kept = JSON.parse(await readFile(artifactPath, "utf8")); } catch { /* No readable prior artifact: write. */ }
    if (kept && sameOutcome(kept, artifact)) artifact = kept;
    else await writeFile(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    // HEAD can move between the check above and the write: re-check after it.
    const writtenProblem = currentTreeProblem();
    if (writtenProblem) return incomplete(`worktree moved during the artifact write: ${writtenProblem.reason}`, writtenProblem);
    const notConfigured = artifact.status === "not_configured";
    return { ok: notConfigured || artifact.allPassed, status: notConfigured ? "not_configured" : artifact.allPassed ? "complete" : "failed", allPassed: artifact.allPassed, ...(notConfigured ? { warning: artifact.warning } : {}), profile: runOptions.profile, headSha: options.headSha, toolchain: pinned, artifactPath: buildValidationResultsPath(options), artifact };
  } catch (error) {
    let stillConfirmed = false;
    try { stillConfirmed = headConfirmed && readHead() === options.headSha; } catch { /* An unconfirmable head writes no artifact. */ }
    return incomplete(error instanceof Error ? error.message : String(error), { writeArtifact: stillConfirmed });
  }
}

type Options = Partial<ReturnType<typeof parseResolveValidationArgs>> & OutputOptions & { failed?: { reason: string; recovery?: string } };

const failure = (error: unknown) => {
  const { message, recovery } = error as Error & { recovery?: unknown };
  return { reason: message, ...(typeof recovery === "string" ? { recovery } : {}) };
};

// A refused call removes the keyed artifact, so no stale pass stays behind.
function parseCliArgs(argv: string[]): Options {
  let options: Options;
  try {
    options = parseResolveValidationArgs(argv);
  } catch (error) {
    removeParseFailedArtifact(argv);
    return { failed: failure(error) };
  }
  const muted = { write: () => true };
  if (!options.help && (preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr: muted }) ?? preflightJqFilter(options.jq, { stderr: muted })) !== undefined) {
    removeParseFailedArtifact(argv);
  }
  return options;
}

async function operate(options: Options) {
  const incomplete = { ok: false, status: "incomplete", allPassed: false, profile: null, headSha: null, toolchain: null };
  if (options.failed) return { ...incomplete, ...options.failed };
  try {
    return await resolveValidation(options as Parameters<typeof resolveValidation>[0]);
  } catch (error) {
    return { ...incomplete, ...failure(error) };
  }
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  exitCode: (result, _options, code) => (code === 2 ? 2 : result.ok ? 0 : 1),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
