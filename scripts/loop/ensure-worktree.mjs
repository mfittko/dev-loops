#!/usr/bin/env node
/**
 * Ensure a loop-owned worktree exists at its canonical namespaced path, then
 * provision it. This is the lifecycle entrypoint: create OR reuse the
 * worktree, then copy/link the configured gitignored files in one step.
 *
 * - Canonical path comes from the shared resolveWorktreePath (namespaced
 *   `tmp/worktrees/dev-loops/<kind>-<n>`), so create/provision/cleanup agree.
 * - `git fetch --prune` every candidate remote (see branchRemoteCandidates)
 *   then `git worktree add` if absent. An existing worktree at the exact path
 *   is REUSED (idempotent); one on a DIFFERENT branch is a hard conflict (we
 *   never clobber); one DETACHED (e.g. ui-review's pinPrHead) is reused as-is
 *   with `branchOrigin: "reused-detached"` — there is no local branch to
 *   associate with a divergence report.
 * - The branch a fresh worktree is created from depends on what already
 *   exists, never on guessing: an existing LOCAL branch of that name is
 *   re-attached as-is; otherwise the first candidate remote (in priority
 *   order: the one `--base` names, then "origin" when it differs) that
 *   already has a matching REMOTE branch is tracked at its tip (never forked
 *   off base — that would silently drop the remote branch's commits); only
 *   when NO candidate has it is a genuinely new branch created off the
 *   resolved base. See `branchOrigin` below. A --single-branch clone may
 *   still fall through to created-from-base for a never-fetched remote
 *   branch — a restricted refspec is not widened by fetch.
 * - A reused local branch (re-attached or already checked out) that is behind
 *   the resolved base is fast-forwarded when it has no commits of its own,
 *   and reported as `baseSync`; a branch with own commits is never rewritten.
 * - Provisioning is invoked via the imported provisionWorktree core (shared
 *   with provision-worktree.mjs's CLI) — not shelled out. It fails soft: a
 *   provision warning never aborts the worktree.
 * - On create, `bun install --frozen-lockfile` runs inside the worktree
 *   first (WORKTREE-DEPS-ISOLATED), then provisioning. On reuse it reruns only
 *   when the fingerprint of bun.lock, the root package.json and the workspace
 *   package.json files differs from node_modules/.dev-loops-deps-stamp.
 *   Fail-soft: the result's `deps` field reports it; a failed or skipped
 *   install never fails the worktree.
 *
 * Prints a JSON result to stdout:
 *   { ok, path, created|reused, base?, branchOrigin, diverged?, baseSync?,
 *     fetchDegraded?, provision: { actions, summary }, deps?, warning?, guard }
 * See the full USAGE block below for the field-by-field contract.
 * A git create failure is a hard error (exit 1); provisioning is fail-soft.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePositiveInteger, requireTokenValue } from "../_cli-primitives.mjs";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { resolveWorktreePath } from "@dev-loops/core/loop/handoff-envelope";
import { normalizeToBareBranch, resolveBaseBranch } from "@dev-loops/core/config";
import { provisionWorktree } from "./provision-worktree.mjs";
import { defaultInstallDeps, ensureDeps, refreshDepsIfChanged } from "./_worktree-deps.mjs";
import { GUARDED_HOOKS, installDefaultBranchGuard } from "@dev-loops/core/loop/default-branch-guard";
import { installCommitMsgGuard } from "@dev-loops/core/loop/commit-msg-guard";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { DEVLOOPS_CONFIG_VARIANTS } from "@dev-loops/core/loop/bash-command-classify";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage:
  ensure-worktree.mjs --repo-root <p> (--issue <n> | --pr <n>) [--branch <name>] [--base <ref>]
Create (or reuse) a loop-owned worktree at its canonical namespaced path
(tmp/worktrees/dev-loops/<kind>-<n>) and provision it in one step.
Required:
  --repo-root <p>   Absolute path to the main checkout (git runs here).
  one of:
  --issue <n>       Issue number (resolves the canonical path).
  --pr <n>          PR number (resolves the canonical path).
Optional:
  --branch <name>   Branch to create/check out (default: <kind>-<n>). A
                     prefixed value is stripped to the bare name — same
                     remote-vs-bare-branch handling as --base: "origin/",
                     "refs/heads/", and "refs/remotes/origin/" always strip,
                     and any OTHER prefix ("upstream/foo") strips only when
                     that first segment is a remote THIS machine has
                     configured.
  --base <ref>      Base ref for a new worktree (default: origin/<repo's
                     auto-detected default branch — origin/HEAD, else
                     main/master; .devloops workflow.baseBranch, when
                     configured, is injected here by the caller as an
                     explicit --base, not self-loaded).
  -h, --help        Show this help.
Output (stdout, JSON):
  { "ok": true, "path": <p>, "created": bool, "reused": bool,
    "base": <ref>,   // present on create: the ref the worktree was created off —
                     // the origin/-prefixed resolved base (default or --base) for
                     // a genuinely new branch, the tracked remote branch
                     // (<remote>/<branch>), or the existing local branch when
                     // re-attached
    "branchOrigin": <str>, // ALWAYS present, on both create and reuse:
                     // "created-from-base" | "tracked-remote" | "reused-local" |
                     // "reused-detached" (an already-existing worktree at this
                     // path with no local branch — e.g. ui-review's pinPrHead)
    "diverged"?: { "remoteRef": <str>, "local": <sha>, "remote": <sha> },
                     // present, on both create and reuse, only when the local
                     // branch has a candidate remote's same-named branch that
                     // has genuinely forked from it (neither is an ancestor of
                     // the other) — the caller decides what to do, this never
                     // silently picks local or remote. Never present for
                     // "reused-detached" (no local branch to compare).
    "baseSync"?: { "base": <ref>, "behind": <n>, "ahead": <n>, "fastForwarded": bool },
                     // present, on both create and reuse, only for a
                     // "reused-local" branch that is behind the resolved base.
                     // fastForwarded:true — it had no commits of its own and was
                     // fast-forwarded (git merge --ff-only) before the dependency
                     // install; false — left unchanged (it has own commits, its
                     // remote branch has commits the base lacks, or git refused,
                     // which also warns on stderr). Absent when the branch is at
                     // or ahead of the base, or the base cannot be compared (warns). A
                     // remote branch that cannot be compared also warns.
    "fetchDegraded"?: true, // present only when at least one candidate
                     // remote's best-effort fetch failed (offline, unknown
                     // remote, ...) — branch resolution above still ran,
                     // just against whatever was already fetched
    "deps"?: { "ok": bool, "ran": bool, "reason"?, "exitCode"?, "stampWritten"? },
                     // the fail-soft bun install --frozen-lockfile result
                     // (ran:false when no bun.lock). On reuse it is present
                     // only when the install ran. stampWritten:false means
                     // the deps stamp could not be written
    "provision": { "actions": [...], "summary": {...} },
    "warning"?: { "code": "dirty_after_provision", "paths": [...] },
                     // present, on both create and reuse, only when
                     // git status --porcelain in the worktree is non-empty after
                     // provisioning (the paths it lists)
    "guard": { "ok": bool, "installed": [...], "refreshed": [...], "skipped": [...],
               "defaultBranches"?: [...], "droppedExplicitBranches"?: [...],
               "reason"? }                              // default-branch guard
               // install result (best-effort; see installDefaultBranchGuard) —
               // always present, on both the create and reuse paths. Guards the
               // repo's own default AND, when it differs, an explicit --base.
    "commitMsgGuard": { "ok": bool, "installed": bool, "refreshed": bool,
               "skipped": bool, "reason"?,
               "requireClaudeSession": bool }            // commit-message
               // contract guard's install result (best-effort; see
               // installCommitMsgGuard) — always present, on both the create
               // and reuse paths. Enforces the opt-in Claude-Session trailer, the
               // no-bare-#N rule, and the conventional-commit subject form.
  }

${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);

export function parseEnsureWorktreeCliArgs(argv) {
  const options = {
    help: false,
    repoRoot: undefined,
    issue: undefined,
    pr: undefined,
    branch: undefined,
    // Undefined (not a literal "origin/main"): ensureWorktree() resolves the
    // real default via resolveBaseBranch when no --base is given, so a
    // master-default (or configured-base, injected via explicit --base by the
    // caller) repo gets the right ref instead of a hardcoded "main" guess.
    base: undefined,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      "repo-root": { type: "string" },
      issue: { type: "string" },
      pr: { type: "string" },
      branch: { type: "string" },
      base: { type: "string" },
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
    if (token.name === "repo-root") {
      options.repoRoot = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (token.name === "issue") {
      options.issue = parsePositiveInteger(requireTokenValue(token, parseError, { flagPattern: /^-/u }), "--issue", parseError);
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePositiveInteger(requireTokenValue(token, parseError, { flagPattern: /^-/u }), "--pr", parseError);
      continue;
    }
    if (token.name === "branch") {
      options.branch = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (token.name === "base") {
      options.base = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  const selectors = [options.issue, options.pr].filter((v) => v !== undefined);
  if (selectors.length === 0) throw parseError("One of --issue or --pr is required");
  if (selectors.length > 1) throw parseError("Provide exactly one of --issue or --pr");
  return options;
}

/** Remote name from a base ref like "origin/main" → "origin". */
function remoteFromBase(base) {
  const slash = base.indexOf("/");
  return slash > 0 ? base.slice(0, slash) : "origin";
}

/**
 * Configured remote names (`git remote`), so a slashed `--base` is only ever
 * split into remote/branch when its first segment genuinely names one. A bare
 * `--base release/1.0` (the shape `workflow.baseBranch` documents, "main" or
 * "spike/foo") has no remote named "release" — treating it as one anyway
 * resolves nothing and, before this fix, fed the same wrong remote into the
 * repo's-own-default lookup below.
 */
function listRemotes(gitCommand, cwd) {
  try {
    return runGit(gitCommand, ["remote"], cwd)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function runGit(gitCommand, args, cwd) {
  return execFileSync(gitCommand, args, {
    cwd,
    env: gitEnvNoDirOverrides(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function revParseOrNull(gitCommand, ref, cwd) {
  try {
    return runGit(gitCommand, ["rev-parse", "--verify", "--quiet", ref], cwd).trim();
  } catch {
    return null;
  }
}

/** True when a local branch ref already exists. */
function branchExists(gitCommand, branch, cwd) {
  return revParseOrNull(gitCommand, `refs/heads/${branch}`, cwd) !== null;
}

/**
 * True when `<remote>/<branch>` is a known remote-tracking ref. Guarded
 * against an empty/whitespace branch (`--verify` on a bare `refs/remotes/foo/`
 * throws either way, but a guard reads as intent, not a coincidental catch).
 * Only the REMOTE-tracking ref counts — a local branch of the same name
 * proves nothing about what a remote has: a `master` repo carrying a stale
 * local `main` must not read as "origin has a main branch" (this backs
 * BOTH the branchOrigin lookup and the default-branch guard's own-default
 * resolution below, which used to duplicate this exact check unguarded).
 * `--verify` with the full path also keeps a TAG named `main` from matching.
 */
function remoteBranchExists(gitCommand, remote, branch, cwd) {
  if (typeof branch !== "string" || branch.trim().length === 0) return false;
  try {
    runGit(gitCommand, ["show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch.trim()}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * True only for a genuine fork (neither ref is an ancestor of the other) —
 * NOT for a plain ahead-or-behind difference, which is the normal state of a
 * local branch carrying commits the remote has not seen yet (or vice versa).
 * Flagging that as "diverged" would fire on every ordinary in-progress branch.
 *
 * `git merge-base --is-ancestor` exit codes: 0 = is an ancestor, 1 = is not —
 * anything else (128: unknown ref, missing objects in a shallow/grafted
 * clone, ...) is a GIT ERROR, not an answer. Treating an error the same as
 * "not an ancestor" fabricated a diverged report out of a broken clone, not a
 * genuine fork — undetermined fails safe to "not diverged" here instead.
 *
 * Exported (in addition to `ensureWorktree`) so this fail-safe distinction is
 * directly testable against a git error (e.g. an unresolvable ref), not just
 * the exit-1 "not an ancestor" case every end-to-end fixture happens to hit.
 */
export function branchesDiverged(gitCommand, localRef, remoteRef, cwd) {
  const isAncestor = (ancestor, descendant) => {
    try {
      runGit(gitCommand, ["merge-base", "--is-ancestor", ancestor, descendant], cwd);
      return true;
    } catch (err) {
      if (err.status === 1) return false;
      throw err;
    }
  };
  try {
    return !isAncestor(localRef, remoteRef) && !isAncestor(remoteRef, localRef);
  } catch {
    return false;
  }
}

/**
 * Remotes to probe for an existing branch, in priority order: the remote
 * `effectiveBase` actually names first (an operator naming `--base
 * upstream/main` is telling us where this worktree's world lives), then
 * "origin" when it differs — so an existing `origin/<branch>` is never
 * invisible just because `--base` pointed at a DIFFERENT remote, which used
 * to silently fork the branch off base with the wrong remote's ref as
 * upstream (the exact clobber this fix exists to prevent). Probing a remote
 * that does not exist is harmless: remoteBranchExists and a fetch of it both
 * fail closed (`false` / a warned, ignored fetch error), never a crash.
 */
function branchRemoteCandidates(baseRemote) {
  return baseRemote === "origin" ? [baseRemote] : [baseRemote, "origin"];
}

/** First candidate remote (in priority order) that already has `branch`, or `null`. */
function findExistingRemoteBranch(gitCommand, root, candidates, branch) {
  return candidates.find((remote) => remoteBranchExists(gitCommand, remote, branch, root)) ?? null;
}

/** Best-effort `git fetch --prune <remote>`; returns false (and warns) on failure. */
function fetchRemoteBestEffort(gitCommand, root, remote) {
  try {
    runGit(gitCommand, ["fetch", "--prune", remote], root);
    return true;
  } catch (err) {
    process.stderr.write(`[ensure-worktree] WARN fetch failed (continuing): ${(err.stderr ?? err.message ?? "").toString().trim()}\n`);
    return false;
  }
}

/**
 * Best-effort fetch every candidate remote; `true` (fetchDegraded) if ANY of
 * them failed. Shared by the create path and the reuse-on-a-local-branch
 * path so both stay in step — a fetch added to one and not the other is
 * exactly the "the same repo state answers differently based on fetch
 * timing" defect the reuse-path fetch itself exists to close.
 */
function fetchCandidatesDegraded(gitCommand, root, candidates) {
  let degraded = false;
  for (const remote of candidates) {
    if (!fetchRemoteBestEffort(gitCommand, root, remote)) degraded = true;
  }
  return degraded;
}

/**
 * Divergence report for the local `branch` against the first of `candidates`
 * (priority order) that already has a matching remote branch, or `undefined`
 * when there is nothing to report (no candidate has the branch, no
 * resolvable SHA, equal SHAs, or a plain ahead/behind difference — not a
 * genuine fork). Shared by BOTH provisioning paths that can land on an
 * already-existing local branch: a fresh worktree re-attaching to one
 * (`branchOrigin: "reused-local"`), and an already-existing worktree being
 * reused outright — a diverged local branch does not stop diverging just
 * because the worktree already existed before this call.
 */
function detectDivergence(gitCommand, root, candidates, branch) {
  const remote = findExistingRemoteBranch(gitCommand, root, candidates, branch);
  if (!remote) return undefined;
  const remoteRef = `${remote}/${branch}`;
  const localSha = revParseOrNull(gitCommand, `refs/heads/${branch}`, root);
  const remoteSha = revParseOrNull(gitCommand, `refs/remotes/${remoteRef}`, root);
  if (!localSha || !remoteSha || localSha === remoteSha) return undefined;
  if (!branchesDiverged(gitCommand, `refs/heads/${branch}`, `refs/remotes/${remoteRef}`, root)) return undefined;
  return { remoteRef, local: localSha, remote: remoteSha };
}

/**
 * Bring a reused local `branch` (checked out in `target`) up to date with
 * `base` when it can be done without rewriting anything: fast-forward only a
 * branch with no commits of its own whose same-named candidate remote branch
 * (if any) is already contained in `base`. Returns the `baseSync` report, or
 * `undefined` when the branch is not behind or the counts cannot be computed.
 * Fail-soft: a git error warns and never throws.
 */
function syncReusedBranchToBase(gitCommand, root, target, candidates, branch, base) {
  const warn = (msg, err) =>
    process.stderr.write(`[ensure-worktree] WARN baseSync ${msg}: ${(err.stderr ?? err.message ?? "").toString().trim().replace(/\s+/g, " ")}\n`);
  let ahead;
  let behind;
  try {
    [ahead, behind] = runGit(gitCommand, ["rev-list", "--left-right", "--count", `refs/heads/${branch}...${base}`], root)
      .trim()
      .split(/\s+/)
      .map(Number);
  } catch (err) {
    warn(`skipped, cannot compare with ${base}`, err);
    return undefined;
  }
  if (behind === 0) return undefined;
  const report = (fastForwarded) => ({ base, behind, ahead, fastForwarded });
  if (ahead > 0) return report(false);
  for (const remote of candidates.filter((r) => remoteBranchExists(gitCommand, r, branch, root))) {
    try {
      runGit(gitCommand, ["merge-base", "--is-ancestor", `refs/remotes/${remote}/${branch}`, base], root);
    } catch (err) {
      // Status 1: the remote branch has commits the base lacks, so a fast-forward would fork from it.
      if (err.status !== 1) warn("skipped, cannot compare remote branch", err);
      return report(false);
    }
  }
  try {
    // Resolve in `root`: a bare `HEAD` would name the reused branch itself inside `target`.
    const baseSha = revParseOrNull(gitCommand, base, root);
    if (!baseSha) return report(false);
    runGit(gitCommand, ["merge", "--ff-only", "--no-autostash", baseSha], target);
    return report(true);
  } catch (err) {
    warn("fast-forward refused", err);
    return report(false);
  }
}

/**
 * Parse `git worktree list --porcelain` into [{ path, branch }]. Branch is the
 * short ref (refs/heads/foo → foo) or null for a detached/bare entry.
 */
function parseWorktreeList(porcelain) {
  const entries = [];
  let cur = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice("worktree ".length).trim(), branch: null };
      entries.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    }
  }
  return entries;
}

/** Branch name from a base ref like "origin/develop" → "develop". */
function branchFromBase(base) {
  const slash = base.indexOf("/");
  return slash > 0 ? base.slice(slash + 1) : base;
}

/**
 * Split a base ref into the remote it actually names and the bare branch —
 * the ONE place that answers "which remote is this base on". The three
 * prefixes `refs/remotes/origin/`, `refs/heads/`, and `origin/` are ALWAYS
 * stripped first (normalizeToBareBranch, an unconditional string reduction —
 * no remote lookup involved; any other prefix survives). What remains
 * is only EVER further split into remote/branch when its first segment
 * genuinely names a configured remote (`git remote`); a bare slashed branch
 * (the shape `workflow.baseBranch` documents — "main" or "spike/foo", or an
 * unrecognized remote) is NOT split and defaults to "origin" — guessing a
 * remote from an unqualified first segment used to silently point the fetch,
 * and every remote-branch lookup keyed off it, at a remote that does not
 * exist (falling through to created-from-base even when the real remote
 * already had the branch).
 */
function resolveRemoteAndBranch(gitCommand, root, base) {
  const bareBase = normalizeToBareBranch(base);
  const remotes = listRemotes(gitCommand, root);
  const maybeRemote = remoteFromBase(bareBase);
  const isRealRemote = remotes.includes(maybeRemote);
  return {
    remote: isRealRemote ? maybeRemote : "origin",
    branch: isRealRemote ? branchFromBase(bareBase) : bareBase,
  };
}

// Git's OWN advertised default for `remote` — `<remote>/HEAD`, set by every
// real `git clone` (and, empirically, by a plain `git fetch` against a remote
// that itself has one). Deliberately does NOT fall back to guessing
// main-before-master the way resolveBaseBranch's auto-detect does: that guess
// is what let a stale remote `main` out-rank a repo whose real default is
// `master` while still reporting `guard.ok: true` — going inert (the caller
// baking in nothing from this source) is the safe failure here, not a guess.
function remoteAdvertisedDefaultBranch(gitCommand, remote, cwd) {
  try {
    const ref = runGit(gitCommand, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], cwd).trim();
    const prefix = `${remote}/`;
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

/**
 * The pre-commit/pre-push hooks live in the ONE common hook directory shared
 * by the primary checkout and every linked worktree — so unlike everything
 * else ensureWorktree does, this is not per-invocation state. Baking in only
 * the per-call `effectiveBase` (an explicit --base, or the resolver's
 * auto-detected guess) would let one `--base origin/develop` call for a
 * stacked worktree REWRITE an already-installed `default="main"` guard to
 * `default="develop"`, after which a commit on the repo's real default
 * silently succeeds while `guard.ok` still reads true.
 *
 * So this always guards the repo's OWN default — resolved fresh from git's
 * advertised `origin/HEAD` (origin hardcoded below: the repo default must not
 * move just because a call's --base names a different remote) on every call,
 * never from a guess — and
 * ADDITIONALLY guards an EXPLICIT `--base` (an operator's flag, or the
 * .devloops workflow.baseBranch the resolver injects as one) when it differs.
 * An auto-detected base that was never given explicitly is never trusted for
 * this: trusting it here would bake in the exact same wrong guess it can
 * itself be. The repo default and the explicit base are returned as two
 * SEPARATE fields (not merged into one list) because installDefaultBranchGuard
 * tracks them under different persistence rules: the repo default is unioned
 * across installs (never lost to a transient resolution failure), the
 * explicit base is replaced wholesale by this call's value (so a later call
 * with a different, or no, explicit base can actually drop it — the base's
 * own worktree must be able to commit again once nothing needs it guarded).
 */
function guardedBranches(gitCommand, root, explicitBase) {
  // "origin" unconditionally: the repo's own default must not move just
  // because this particular call's --base happens to name a different
  // remote (or, worse, a bare slashed branch that only LOOKS like one).
  const repoDefaultCandidate = remoteAdvertisedDefaultBranch(gitCommand, "origin", root);
  const repoDefault = repoDefaultCandidate && remoteBranchExists(gitCommand, "origin", repoDefaultCandidate, root)
    ? repoDefaultCandidate
    : null;

  let explicitCandidate = null;
  if (explicitBase) {
    // resolveRemoteAndBranch reduces refs/heads/<b>, refs/remotes/origin/<b>,
    // and origin/<b> to the bare name first (via the same helper
    // resolveBaseBranch already trusts), then only splits off a remote when
    // the first segment is an actually configured one — a hand-rolled
    // remote/branch split used to leave refs/heads/develop and
    // refs/remotes/origin/develop unrecognized (dropping the operator's
    // explicit base unguarded) while origin/HEAD resolved to a phantom "HEAD"
    // branch (a guard for a branch nobody has).
    const { remote, branch } = resolveRemoteAndBranch(gitCommand, root, explicitBase);
    explicitCandidate = branch !== "HEAD" && remoteBranchExists(gitCommand, remote, branch, root) ? branch : null;
  }

  return { repoDefault, explicitBase: explicitCandidate };
}

// The COMMON git dir, not the per-worktree one: `--absolute-git-dir` in a
// linked worktree resolves to `.git/worktrees/<name>`, a hooks directory git
// never executes for anything — installing there reports guard.ok: true for
// a hook that can never fire. `--git-common-dir` is identical for the main
// checkout and every linked worktree, which is what every hook install must
// target since hooks are resolved from the common directory. Shared by
// installGuard (default-branch) and installCommitMsgGuardForRoot
// (commit-msg): both hooks install into the same directory the same way.
function resolveHooksInstallTarget(gitCommand, root) {
  // --path-format=absolute needs git >= 2.31; fall back to resolving the
  // (possibly relative) --git-common-dir against the invocation root so an
  // older git still targets the right directory instead of failing the guard.
  let gitDir;
  try {
    gitDir = runGit(gitCommand, ["rev-parse", "--path-format=absolute", "--git-common-dir"], root).trim();
  } catch {
    gitDir = path.resolve(root, runGit(gitCommand, ["rev-parse", "--git-common-dir"], root).trim());
  }
  let hooksPathOverride = null;
  try {
    // Exit 0 means SET (even to ""), exit 1 means unset — `.trim() || null`
    // collapsed both to the same null, so `core.hooksPath=""` (git runs NO
    // hooks at all in that case) read as "unset" and installed hooks git
    // would never execute while reporting guard.ok: true.
    hooksPathOverride = runGit(gitCommand, ["config", "--get", "core.hooksPath"], root).trim();
  } catch {
    hooksPathOverride = null; // unset — `git config --get` exits 1, which is the normal case
  }
  return { gitDir, hooksPathOverride };
}

function installGuard(gitCommand, root, explicitBase) {
  try {
    const { gitDir, hooksPathOverride } = resolveHooksInstallTarget(gitCommand, root);
    const { repoDefault, explicitBase: explicitBranch } = guardedBranches(gitCommand, root, explicitBase);
    const result = installDefaultBranchGuard({
      gitDir,
      defaultBranches: repoDefault,
      explicitBaseBranches: explicitBranch,
      hooksPathOverride,
    });
    if (!result.ok) {
      // A structured refusal (core.hooksPath set, unsafe branch name, bad
      // gitDir) is otherwise silent: emitResult strips `guard` entirely under
      // --jq/--silent, the documented invocation style, so this stderr line is
      // the only signal an operator gets that nothing was installed.
      process.stderr.write(`[ensure-worktree] WARN default-branch guard not installed: ${result.reason}\n`);
    } else if (result.reason) {
      // ok:true degraded states that carry a reason (a dropped unsafe explicit
      // base, an inert or all-foreign install) surface the same way. A
      // PARTIALLY foreign install carries no reason and stays visible only in
      // guard.skipped.
      process.stderr.write(`[ensure-worktree] WARN default-branch guard degraded: ${result.reason}\n`);
    }
    return result;
  } catch (err) {
    const detail = (err?.stderr ?? err?.message ?? "").toString().trim();
    process.stderr.write(`[ensure-worktree] WARN default-branch guard not installed: ${detail}\n`);
    // Same shape as installDefaultBranchGuard's own refuse(): one skipped
    // entry per guarded hook, not an empty list that reads as "nothing is
    // unguarded" when in fact neither hook could be installed.
    return {
      ok: false,
      installed: [],
      refreshed: [],
      skipped: GUARDED_HOOKS.map((hook) => ({ hook, reason: detail })),
      reason: detail,
    };
  }
}

// worktree.commitMsgGuard.requireClaudeSession, read ONLY from
// the .devloops family at refs/remotes/origin/<default>: never the working
// tree, a PR head, env, git config or a flag, so one worktree cannot change
// the policy of the shared hook. Absent policy -> false (built-in default);
// an existing but unreadable/unparsable/non-boolean policy -> true + WARN, so
// an unreadable policy never loosens the guard. Probe order and
// existence-before-read mirror readHeadDevloopsSource.
function readRequireClaudeSession(gitCommand, root) {
  const repoDefault = guardedBranches(gitCommand, root, null).repoDefault;
  if (!repoDefault) return false;
  for (const name of DEVLOOPS_CONFIG_VARIANTS.map((variant) => `.devloops${variant}`)) {
    const ref = `refs/remotes/origin/${repoDefault}:${name}`;
    try {
      runGit(gitCommand, ["cat-file", "-e", ref], root);
    } catch {
      continue; // absent at this extension
    }
    const warn = (why) => {
      process.stderr.write(`[ensure-worktree] WARN default-branch ${name} ${why}; requiring the Claude-Session trailer\n`);
      return true;
    };
    let parsed;
    try {
      parsed = parseYaml(runGit(gitCommand, ["show", ref], root)) ?? {};
    } catch {
      return warn("is unreadable or does not parse");
    }
    const value = parsed?.worktree?.commitMsgGuard?.requireClaudeSession;
    if (value === undefined) return false;
    return typeof value === "boolean" ? value : warn("sets worktree.commitMsgGuard.requireClaudeSession to a non-boolean value");
  }
  return false;
}

// Installs the commit-msg contract guard alongside the default-branch guard
// above — same resolveHooksInstallTarget, same common hooks directory, so it
// rides into every worktree the same way. Best-effort, like installGuard: a
// failure here never fails the worktree.
function installCommitMsgGuardForRoot(gitCommand, root) {
  try {
    const { gitDir, hooksPathOverride } = resolveHooksInstallTarget(gitCommand, root);
    const requireClaudeSession = readRequireClaudeSession(gitCommand, root);
    const result = installCommitMsgGuard({ gitDir, hooksPathOverride, requireClaudeSession });
    if (!result.ok) {
      process.stderr.write(`[ensure-worktree] WARN commit-msg guard not installed: ${result.reason}\n`);
    }
    return { ...result, requireClaudeSession };
  } catch (err) {
    const detail = (err?.stderr ?? err?.message ?? "").toString().trim();
    process.stderr.write(`[ensure-worktree] WARN commit-msg guard not installed: ${detail}\n`);
    return { ok: false, installed: false, refreshed: false, skipped: true, reason: detail, requireClaudeSession: false };
  }
}

// A provisioned worktree must be clean; list untracked/modified paths so a dirty-tree prerequisite is reported, not discovered later.
function dirtyAfterProvision(gitCommand, target) {
  // -z, --untracked-files=all and --no-renames pin the output against status.showUntrackedFiles, core.quotePath and status.renames: one entry per path, no rename source fields.
  const paths = runGit(gitCommand, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"], target).split("\0").filter(Boolean).map((f) => f.slice(3));
  return paths.length > 0 ? { warning: { code: "dirty_after_provision", paths } } : {};
}

export async function ensureWorktree(
  { repoRoot, issue, pr, branch, base },
  { gitCommand = "git", provision = provisionWorktree, installDeps = defaultInstallDeps } = {},
) {
  const root = path.resolve(repoRoot);
  // --base/--branch are refs/names an operator (or a config value) may hand
  // in with incidental whitespace — trimmed up front so every use below (the
  // "origin/" prefix match inside resolveRemoteAndBranch included) sees the
  // same value. A PREFIX-ONLY --base ("origin/", "refs/heads/", OR a
  // configured-remote prefix like "upstream/" — resolveRemoteAndBranch, not a
  // bare normalizeToBareBranch, so this catches the same remote prefixes
  // --branch's own emptiness check below does) normalizes to empty — treated
  // as UNSET (falls through to auto-detect below), matching resolveBaseBranch's
  // own documented prefix-only-is-unset contract for a configured
  // workflow.baseBranch value, rather than reaching git as the invalid ref
  // "origin/" ("fatal: invalid reference: origin/").
  if (typeof base === "string") base = base.trim();
  // Resolved once here (not re-resolved below): when base survives, it IS
  // effectiveBase verbatim, so re-running resolveRemoteAndBranch on the same
  // string later would spawn a second, redundant `git remote`.
  let resolvedBase = typeof base === "string" ? resolveRemoteAndBranch(gitCommand, root, base) : null;
  if (resolvedBase && resolvedBase.branch.length === 0) {
    base = undefined;
    resolvedBase = null;
  }
  const kind = issue !== undefined ? "issue" : "pr";
  const number = issue !== undefined ? issue : pr;
  const target = resolveWorktreePath({ repoRoot: root, kind, number });
  // resolveRemoteAndBranch (not a bare normalizeToBareBranch) so an explicit
  // --branch is ALSO stripped of a configured-remote prefix ("upstream/
  // feature-x" → "feature-x" when "upstream" is a real remote, not just
  // "origin/..."): an explicit --branch is a NAME, not a ref — passing a
  // remote-ref shape by habit used to build a literal nested local branch
  // ("origin/origin/feature-x") below, missing the real remote branch and
  // forking an ambiguous new one off base instead. Falls back to the default
  // name when normalizing collapses to empty ("--branch origin/" strips to
  // "", never a valid branch name).
  const trimmedBranch = typeof branch === "string" ? branch.trim() : "";
  const normalizedBranch = trimmedBranch ? resolveRemoteAndBranch(gitCommand, root, trimmedBranch).branch : "";
  const wantBranch = normalizedBranch || `${kind}-${number}`;
  // No explicit --base: auto-detect the real default branch at `root` (origin/HEAD,
  // else main/master) instead of a hardcoded "origin/main" guess. This script stays
  // a config-agnostic primitive — it never loads .devloops itself; a configured
  // workflow.baseBranch reaches here only via an explicit --base the resolver/skill
  // injects (which always wins over this auto-detected default).
  const effectiveBase = base || `origin/${resolveBaseBranch(undefined, { cwd: root })}`;
  // The remote effectiveBase actually names — validated against `git remote`,
  // never guessed from an unqualified first segment (see resolveRemoteAndBranch)
  // — plus "origin" as a fallback candidate when it differs (see
  // branchRemoteCandidates): an existing origin/<branch> must never be
  // invisible just because --base pointed at a different remote (e.g. a fork
  // workflow's `--base upstream/main`), or the branch is silently forked off
  // base with the WRONG remote as upstream.
  const { remote: baseRemote } = resolvedBase ?? resolveRemoteAndBranch(gitCommand, root, effectiveBase);
  const remoteCandidates = branchRemoteCandidates(baseRemote);

  // Idempotency / conflict check BEFORE any mutation.
  const list = parseWorktreeList(runGit(gitCommand, ["worktree", "list", "--porcelain"], root));
  const canonicalTarget = realpathNearestExisting(target);
  const existing = list.find((e) => realpathNearestExisting(e.path) === canonicalTarget);
  if (existing) {
    if (existing.branch && existing.branch !== wantBranch) {
      // Hard conflict — never clobber an unrelated worktree at our path.
      throw new Error(
        `worktree conflict: ${target} already checked out on branch "${existing.branch}", not "${wantBranch}"`,
      );
    }
    // Reuse: still (re-)provision — provisioning is idempotent, on BOTH the
    // detached and local-branch reuse outcomes below.
    if (!existing.branch) {
      const deps = refreshDepsIfChanged(target, installDeps);
      const summary = await provision({ worktreePath: target, repoRoot: root });
      const dirty = dirtyAfterProvision(gitCommand, target);
      // DETACHED HEAD (e.g. ui-review's pinPrHead runs `git checkout --detach`
      // inside the worktree): there is no local branch here to associate a divergence
      // report with — report the honest origin instead of fabricating
      // "reused-local" (or a diverged report) for a branch this worktree
      // isn't even on.
      return {
        ok: true,
        path: target,
        created: false,
        reused: true,
        branchOrigin: "reused-detached",
        ...dirty,
        ...(deps.ran ? { deps } : {}),
        provision: summary,
        guard: installGuard(gitCommand, root, base),
        commitMsgGuard: installCommitMsgGuardForRoot(gitCommand, root),
      };
    }
    // Fetch before the divergence check (mirroring the create path below) so
    // it answers from freshly-fetched remote-tracking refs rather than
    // whatever the operator last happened to fetch — the same repo state
    // must not answer differently purely based on fetch timing.
    const fetchDegraded = fetchCandidatesDegraded(gitCommand, root, remoteCandidates);
    const baseSync = syncReusedBranchToBase(gitCommand, root, target, remoteCandidates, wantBranch, effectiveBase);
    // After the fast-forward, so the report describes the branch the result returns.
    const diverged = detectDivergence(gitCommand, root, remoteCandidates, wantBranch);
    // After the fast-forward, so the refresh sees the lockfile the branch now carries.
    const deps = refreshDepsIfChanged(target, installDeps);
    const summary = await provision({ worktreePath: target, repoRoot: root });
    const dirty = dirtyAfterProvision(gitCommand, target);
    return {
      ok: true,
      path: target,
      created: false,
      reused: true,
      branchOrigin: "reused-local",
      ...(diverged ? { diverged } : {}),
      ...(baseSync ? { baseSync } : {}),
      ...dirty,
      ...(deps.ran ? { deps } : {}),
      ...(fetchDegraded ? { fetchDegraded: true } : {}),
      provision: summary,
      guard: installGuard(gitCommand, root, base),
      commitMsgGuard: installCommitMsgGuardForRoot(gitCommand, root),
    };
  }

  // Create. fetch is best-effort (offline reuse of a local base ref still works),
  // but `git worktree add` failing is a HARD error.
  const fetchDegraded = fetchCandidatesDegraded(gitCommand, root, remoteCandidates);
  // Three ways the worktree's branch can come into being, in priority order:
  //   1. A LOCAL branch of that name already exists (worktree removed but the
  //      branch left behind) → re-attach to it (`branchOrigin: "reused-local"`).
  //      `git worktree add -b` fails on an existing branch, so this is not
  //      optional — attaching plainly is the only way to reuse it.
  //   2. No local branch, but the first candidate remote (in priority order)
  //      that already has one → check out a NEW local branch tracking THAT
  //      remote's `<name>` at its tip (`branchOrigin: "tracked-remote"`).
  //      Forking a fresh branch off `effectiveBase` here would silently sit
  //      the worktree at base with none of the existing branch's commits,
  //      upstream set to base — one `git push` away from clobbering whatever
  //      the remote branch holds.
  //   3. NO candidate has it → the branch is genuinely new, created off
  //      `effectiveBase` (the origin/-prefixed auto-detected default, or an
  //      explicit --base) (`branchOrigin: "created-from-base"`).
  // Report the ref the worktree was created off, and which of the three paths
  // was taken, so callers/tests can tell them apart.
  let createdBase;
  let branchOrigin;
  let diverged;
  let baseSync;
  if (branchExists(gitCommand, wantBranch, root)) {
    createdBase = wantBranch;
    branchOrigin = "reused-local";
    runGit(gitCommand, ["worktree", "add", target, wantBranch], root);
    // A local branch that has genuinely forked from a candidate remote's
    // same-named branch is never silently resolved one way or the other —
    // report it so the caller can decide, instead of masking a
    // rewrite-in-progress remote (or a stale local branch) as an ordinary
    // re-attach.
    // Sync first, so the divergence check reads the post-fast-forward branch.
    baseSync = syncReusedBranchToBase(gitCommand, root, target, remoteCandidates, wantBranch, effectiveBase);
    diverged = detectDivergence(gitCommand, root, remoteCandidates, wantBranch);
  } else {
    const foundRemote = findExistingRemoteBranch(gitCommand, root, remoteCandidates, wantBranch);
    if (foundRemote) {
      const remoteRef = `${foundRemote}/${wantBranch}`;
      createdBase = remoteRef;
      branchOrigin = "tracked-remote";
      runGit(gitCommand, ["worktree", "add", "-b", wantBranch, "--track", target, remoteRef], root);
    } else {
      createdBase = effectiveBase;
      branchOrigin = "created-from-base";
      runGit(gitCommand, ["worktree", "add", "-b", wantBranch, target, effectiveBase], root);
    }
  }

  // Install before provision: provision's @dev-loops/core link then lands on top.
  const deps = ensureDeps(target, installDeps);
  const summary = await provision({ worktreePath: target, repoRoot: root });
  const dirty = dirtyAfterProvision(gitCommand, target);
  return {
    ok: true,
    path: target,
    created: true,
    reused: false,
    base: createdBase,
    branchOrigin,
    ...(diverged ? { diverged } : {}),
    ...(baseSync ? { baseSync } : {}),
    ...(fetchDegraded ? { fetchDegraded: true } : {}),
    deps,
    provision: summary,
    ...dirty,
    guard: installGuard(gitCommand, root, base),
    commitMsgGuard: installCommitMsgGuardForRoot(gitCommand, root),
  };
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseEnsureWorktreeCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await ensureWorktree(options);
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
