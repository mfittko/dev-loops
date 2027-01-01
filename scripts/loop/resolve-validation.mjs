#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { ValidationConfig, resolveValidationConfig } from "@dev-loops/core/config";
import { resolveTargetedValidation, selectAutoValidation } from "@dev-loops/core/loop/validation-classify";
import { LOOP_DERIVED_CI_CHECK_NAMES, deriveLoopCiStatusFromRollup, partitionEntriesByCheckName } from "@dev-loops/core/loop/copilot-ci-status";

import { parsePrNumber, shellQuote } from "../_cli-primitives.mjs";
import { commandEnv } from "./_worktree-deps.mjs";
import { isBranchName, normalizeBaseBranch } from "../lib/anchor-base-ref.mjs";
import { isDirectCliRun, parseJsonText } from "../_core-helpers.mjs";
import { LIFECYCLE_GATES, normalizeGate, normalizeHeadSha } from "../github/_gate-names.mjs";
import { readCountedRollup } from "../github/observe-head-ci.mjs";
import { buildValidationResultsPath } from "../github/write-gate-context.mjs";
import { JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { buildValidationArtifact, classifyPackageSuites, defaultReadPrTitle, parseRunGateValidationCliArgs, readPackageScripts, runKillable, stripAnsi } from "./run-gate-validation.mjs";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { staleBaseReason } from "./pre-write-remote-freshness-guard.mjs";
import { DEVLOOPS_CONFIG_PATHS } from "./check-adr-tripwire.mjs";
import { readDefaultBranchConfig } from "./standing-authorization.mjs";

const USAGE = `Usage: dev-loops gate resolve-validation --profile <auto|targeted|full-repository> --repo <owner/name> --pr <number> --gate <gate> --head-sha <full SHA> [--suite <script>]... [--tmp-root <dir>] [--base <branch>]\nTargeted profile requires at least one explicit --suite. Profile auto selects the profile and suites from the changed paths and takes no --suite.\n--base names the PR base: the stale-base check and the changed-path diff use origin/<branch>. Without it they use origin/HEAD.\n${JQ_OUTPUT_USAGE}`;

async function removeParseFailedArtifact(argv) {
  const identity = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--(repo|pr|gate|head-sha|tmp-root)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    const name = match[1];
    identity[name] = match[2] ?? argv[++i];
  }
  if (!["repo", "pr", "gate", "head-sha"].every((name) => identity[name])) return;
  try {
    const artifactPath = buildValidationResultsPath({
      repo: identity.repo.trim(), pr: parsePrNumber(identity.pr), gate: normalizeGate(identity.gate),
      headSha: normalizeHeadSha(identity["head-sha"]), tmpRoot: identity["tmp-root"]?.trim() ?? "tmp",
    });
    const repoRoot = resolveRepoRoot(process.cwd());
    const absolutePath = path.resolve(repoRoot, artifactPath);
    const relativePath = path.relative(repoRoot, absolutePath);
    if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) return;
    const realRelativePath = path.relative(await realpath(repoRoot), await realpath(path.dirname(absolutePath)));
    if (realRelativePath === ".." || realRelativePath.startsWith(`..${path.sep}`) || path.isAbsolute(realRelativePath)) return;
    await rm(absolutePath, { force: true });
  } catch { /* Invalid identity has no trustworthy keyed artifact to remove. */ }
}

export function parseResolveValidationArgs(argv) {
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
// one time limit. A hung gh call rejects: ci-only resolves typed incomplete; local reads once more, then omits `currentHeadCi`.
export async function defaultReadCi({ repo, pr, headSha }, { timeoutMs = 10_000, run = runKillable(timeoutMs) } = {}) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`reading the PR CI status timed out after ${timeoutMs}ms`)), timeoutMs); });
  // The live head, which a moved head must report; `rollup` is null then.
  let view;
  const runChild = async (command, args, env) => {
    const result = await run(command, args, env);
    if (args[0] === "pr") {
      if (result.code !== 0) throw new Error(`gh pr view failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
      view = parseJsonText(result.stdout, { label: "gh pr view" });
    }
    return result;
  };
  try {
    const { rollup } = await Promise.race([readCountedRollup({ repo, pr, headSha }, { env: process.env, ghCommand: "gh", runChild }), timeout]);
    return { headSha: view.headRefOid, rollup };
  } finally {
    clearTimeout(timer);
  }
}

// The validation block as the default branch declares it (ADR 0137): the only
// trusted source of the command, mode and paths. The base is `origin/HEAD`, as
// `readDefaultBranchConfig` reads it, never the checkout's `workflow.baseBranch`
// (a PR could point that at its own branch). A default branch with no `.devloops`
// family file is an absent block, so the `ci-only` default applies. Returns the
// resolved block or a refusal reason.
export function readBaseValidation(repoRoot) {
  const base = readDefaultBranchConfig({ repoRoot });
  if (!base.ok && !base.noConfigFile) return { reason: `cannot read the base branch validation config: ${base.detail}`, state: base.state };
  const doc = base.ok ? base.parsed : undefined;
  if (doc != null && (typeof doc !== "object" || Array.isArray(doc))) return { reason: "base branch validation config is malformed" };
  const parsed = ValidationConfig.optional().safeParse(doc?.validation);
  if (!parsed.success) return { reason: "base branch validation config is malformed" };
  // `absent`: no validation key, or a block with no keys.
  const absent = parsed.data === undefined || Object.keys(parsed.data).length === 0;
  return { validation: resolveValidationConfig({ validation: parsed.data }), absent };
}

// SKIPPED and NEUTRAL count as success in the shared rollup status, but a rollup with no SUCCESS entry ran no suite.
const ranSuite = (entries) => entries.some((entry) => String(entry?.conclusion ?? "").toUpperCase() === "SUCCESS" || String(entry?.state ?? "").toUpperCase() === "SUCCESS");

// True only for green CI at `headSha`. A failed or timed-out read is retried once; an unreadable CI is not green.
async function hasGreenHeadCi({ repo, pr, headSha }, readCi) {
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
export function readCheckoutValidation(repoRoot) {
  const name = DEVLOOPS_CONFIG_PATHS.find((candidate) => existsSync(path.join(repoRoot, candidate)));
  let raw;
  try {
    raw = name ? (name.endsWith(".json") ? JSON.parse : parseYaml)(readFileSync(path.join(repoRoot, name), "utf8"))?.validation : undefined;
  } catch { return { reason: `checkout ${name} does not parse` }; }
  const parsed = ValidationConfig.optional().safeParse(raw);
  if (!parsed.success) return { reason: "checkout validation config is malformed" };
  return { validation: resolveValidationConfig({ validation: parsed.data }) };
}

// GATE-EXEC-VALIDATION-RESOLUTION: `paths` is never executed by the gate, so a difference in `paths`
// alone is admitted. Any other difference refuses. Execution reads only the base block, and a targeted
// request's suites are replaced by the suites the base paths select in `resolveValidation`.
export function validationDifferenceRefusal(checkout, base) {
  const { paths: _checkoutPaths, ...checkoutRest } = checkout;
  const { paths: _basePaths, ...baseRest } = base;
  if (JSON.stringify(checkoutRest) === JSON.stringify(baseRest)) return null;
  return "validation config differs from the base branch config, which is read from the default branch (origin/HEAD): a config-source change needs review before validation runs";
}

// Run the declared full command (the base branch's `validation.fullCommand`,
// never PR content) through `sh -c` and shape its result like a package suite.
function runDeclaredFullCommand(command, { repo, pr, gate, headSha, tmpRoot }, { repoRoot, env }) {
  return new Promise((resolve, reject) => {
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

export async function resolveValidation(options, { repoRoot = resolveRepoRoot(process.cwd()), env = process.env, readCi = defaultReadCi, readPrTitle = defaultReadPrTitle } = {}) {
  const artifactPath = path.resolve(repoRoot, buildValidationResultsPath(options));
  // An incomplete outcome replaces any earlier same-head evidence with a typed
  // incomplete record, so the verdict writer sees that the round resolved its
  // validation and every reader sees `allPassed: false`. The old file goes
  // first: a failed write leaves the artifact absent, never a stale pass.
  // A tree whose HEAD is not the requested head gets no artifact at all: the
  // run is in the wrong checkout, so the verdict writer must see it as absent.
  const incomplete = async (reason, { writeArtifact = true, recovery } = {}) => {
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
    // A PR that edits its own validation block never runs what it declared.
    const refusal = validationDifferenceRefusal(checkout.validation, base.validation);
    if (refusal) {
      // GATE-EXEC-BASE-REFRESH: a stale draft_gate head can differ from the base block because the base moved on or because the PR edited it; the reason names both.
      const staleDraft = options.gate === "draft_gate" ? await staleBaseReason({ base: options.base, head: options.headSha, cwd: repoRoot, env }) : null;
      return incomplete(staleDraft ? `${refusal} The head is also stale: ${staleDraft}` : refusal);
    }
    const { mode, fullCommand } = base.validation;
    // GATE-EXEC-VALIDATION-RESOLUTION: an admitted paths-only difference must not let checkout `paths` choose the suites.
    // The base paths select the suites for the PR's changed paths. When they select full-repository validation or no gate suite,
    // the full-repository profile runs, as it does with no difference; a PR cannot narrow it.
    let runOptions = options;
    // `--profile auto` always selects from the changed paths, in every mode (ADR 0165).
    const auto = options.profile === "auto";
    if (auto || (mode === "local" && options.profile === "targeted" && existsSync(path.join(repoRoot, "package.json")) && JSON.stringify(checkout.validation.paths) !== JSON.stringify(base.validation.paths))) {
      const diffBase = options.base ? `refs/remotes/origin/${options.base}` : "origin/HEAD";
      const diff = (...extra) => execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", ...extra, `${diffBase}...${options.headSha}`], { cwd: repoRoot, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).split("\0").filter(Boolean).sort();
      let selected;
      try {
        const changed = diff();
        // Under auto a deleted path (a rename counts as one under --no-renames) selects full-repository validation (ADR 0165); the explicit-targeted path keeps its behavior.
        selected = auto
          ? selectAutoValidation({ changedPaths: changed, deletedPaths: diff("--diff-filter=D"), validationPaths: base.validation.paths })
          : resolveTargetedValidation(changed, base.validation.paths);
      } catch (error) {
        // ADR 0165: auto falls back to full validation when the diff is unresolvable (no origin/HEAD, no merge base).
        if (!auto) throw error;
        selected = { profile: "full-repository", gateSuites: [] };
      }
      // As in validation-record.mjs, local mode with package.json selects targeted only when the gate suites classify as targeted; a throw (suite missing from package.json) counts as not targeted.
      let suitesTargeted = true;
      if (auto && mode === "local" && existsSync(path.join(repoRoot, "package.json"))) {
        try { suitesTargeted = classifyPackageSuites(selected.gateSuites, await readPackageScripts(repoRoot)) === "targeted"; } catch { suitesTargeted = false; }
      }
      runOptions = selected.profile === "targeted" && selected.gateSuites.length > 0 && suitesTargeted ? { ...options, profile: "targeted", suites: selected.gateSuites } : { ...options, profile: "full-repository", suites: ["verify"] };
    }
    // A declared command also serves a targeted request in a repo without package.json.
    const declared = mode === "local" && fullCommand && (runOptions.profile === "full-repository" || !existsSync(path.join(repoRoot, "package.json"))) && fullCommand;
    let pinned = null;
    let artifact;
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
            && JSON.stringify(prior.suites.map((s) => s.name)) === JSON.stringify(runOptions.suites)
            && prior.suites.every((s) => s.exitCode === 0)) {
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
    const sameOutcome = (a, b) => JSON.stringify({ ...a, generatedAt: 0 }) === JSON.stringify({ ...b, generatedAt: 0 });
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

export async function main(argv = process.argv.slice(2)) {
  let result;
  let options;
  try {
    options = parseResolveValidationArgs(argv);
    if (options.help) { process.stdout.write(`${USAGE}\n`); return; }
    if (preflightJqFilter(options.jq) === 2) { await removeParseFailedArtifact(argv); process.exitCode = 2; return; }
    result = await resolveValidation(options);
  } catch (error) {
    if (!options) await removeParseFailedArtifact(argv);
    result = { ok: false, status: "incomplete", allPassed: false, profile: null, headSha: null, toolchain: null, reason: error instanceof Error ? error.message : String(error), ...(typeof error?.recovery === "string" ? { recovery: error.recovery } : {}) };
  }
  const emitted = emitResult(result, { jq: options?.jq, silent: options?.silent });
  process.exitCode = emitted === 2 ? 2 : result.ok ? 0 : 1;
}

if (isDirectCliRun(import.meta.url)) await main();
