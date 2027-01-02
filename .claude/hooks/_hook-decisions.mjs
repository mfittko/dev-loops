// GENERATED from packages/core/src/claude/hook-decisions.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Pure decision logic for the Claude Code dev-loop hooks.
 *
 * The hook *scripts* are thin: they read the PreToolUse/PostToolUse stdin payload, gather facts
 * (git tracked/ignored status, gate-evidence result), and call these pure deciders. Keeping the
 * decisions here makes the deny/allow boundary fully unit-testable without spawning hooks, and
 * keeps the Claude-specific stdin/stdout IO at the edge.
 *
 * The deciders are side-effect free and read no work-order file. The hook reads the two file facts they take with
 * `isRootPullLineWithIndexEntry` and `isIndexedEmitterVerdict`.
 */

import { statSync } from "node:fs";
import { readScriptNames, stripLeadingWrappers, tokenizeShellCommand } from "./_bash-command-classify.mjs";
import { resolveRunId } from "./_run-context.mjs";
import { isUnderWorktreePath } from "./_worktree-guard.mjs";
import { DISPATCH_POINTER_MAX_BYTES, EXECUTION_IDENTITY_RE, IDENTITY_ROLES, executionIndexPath, rolesWith } from "./_work-order-digest.mjs";
import {
  DEV_LOOP_AGENT_TYPE,
  GATE_COORDINATOR_AGENT_TYPE,
  POLICY_HOOK_COMPLIANT_FORMS,
  decideBashGateDeny,
  isCoordinatorRole,
  normalizeAgentType,
  withHookMarker,
} from "./_bash-gate-decisions.mjs";

// The harness-neutral Bash-gate deny rules and the agent-name helpers live in
// ../loop/bash-gate-decisions.mjs, where a second adapter can reach the same bodies instead of
// copying them. The seam keeps every name it previously exported and additionally re-exports the
// moved decisions — BASH_GATE_RULES, decideBashGateDeny — for callers that
// want them. The coordinator boundary stays a predicate (`isCoordinatorRole`), never the mutable Set
// behind it.
export { BASH_GATE_RULES, DEV_LOOP_AGENT_TYPE, GATE_COORDINATOR_AGENT_TYPE, decideBashGateDeny, normalizeAgentType } from "./_bash-gate-decisions.mjs";

/**
 * @typedef {Object} HookDecision
 * @property {"allow"|"deny"|"block"} decision — `block` is the SubagentStop vocabulary
 *   (exit 2 + plain-text stderr), used by `decideSubagentStopGuard`; `allow`/`deny` are the PreToolUse
 *   vocabulary used by `decideBashGate`/`decideWriteGuard`.
 * @property {string} [reason] - Human-readable reason (shown to the agent on deny/block).
 * @property {boolean} [advisory] - True on an `allow` that carries a reason for the actor to read (the read-only-role stop exemption, or a continued stop with uncommitted changes).
 * @property {"raw-write"|"external-write"} [kind] - On a raw write deny that the hook may explain with its comment text.
 */

const ALLOW = Object.freeze({ decision: "allow" });

/** Worker agents that keep write access to tracked worktree files under the main-agent read-only boundary. */
const WORKER_AGENT_TYPES = new Set(rolesWith("worker"));
/** A worker by bare name or the `dev-loops:` plugin namespace only; `otherplugin:docs` is not a worker. */
const isWorkerAgentType = (agentType) =>
  typeof agentType === "string" && WORKER_AGENT_TYPES.has(agentType.startsWith("dev-loops:") ? agentType.slice("dev-loops:".length) : agentType);

/**
 * The read-only judge holds Bash only to pull its work order (ADR 0106), run its decision check and run the read-only search commands (ADR 0269). The pull command
 * is the dispatch envelope's pull line with shell-inert values, so chaining, redirection and
 * substitution cannot match.
 */
export const JUDGE_AGENT_TYPE = "judge";
const IDENTITY_PATTERN = EXECUTION_IDENTITY_RE.source.slice(1, -1);
// The plain sanctioned pull line: the short form that carries the execution identity alone (ADR 0115).
const SANCTIONED_WORK_ORDER_PULL_RE = new RegExp(`^dev-loops-run scripts/github/pull-work-order\\.mjs (${IDENTITY_PATTERN})$`);
// The root form: the launcher runs the pull in the round's checkout. A safe root is an absolute path of ASCII letters, digits and `. _ / -` with no `..`, as in the decision check line.
const SAFE_ROOT_PATTERN = "\\/[\\w.\\/-]+";
const SAFE_ROOT_RE = new RegExp(`^${SAFE_ROOT_PATTERN}$`);
const hasDotDot = (root) => root.includes("..");
const SANCTIONED_ROOT_PULL_RE = new RegExp(`^dev-loops-run --repo-root (${SAFE_ROOT_PATTERN}) scripts/github/pull-work-order\\.mjs (${IDENTITY_PATTERN})$`);

/** Of the exact root context pull line with a safe root, its root and execution identity. */
export function parseRootContextPullLine(command) {
  const match = typeof command === "string" ? SANCTIONED_ROOT_PULL_RE.exec(command.trim()) : null;
  return match && !hasDotDot(match[1]) ? { root: match[1], executionIdentity: match[2] } : null;
}

// The two template forms of ADR 2482, each plain or with the root prefix: the bound pull `--role <role> <executionIdentity>`
// and the lookup `--role <role>`. The role must be a registered role, and a bound pull's role must be the role of the identity prefix.
const TEMPLATE_PULL_RE = new RegExp(`^dev-loops-run (?:--repo-root (${SAFE_ROOT_PATTERN}) )?scripts/github/pull-work-order\\.mjs --role (${Object.values(IDENTITY_ROLES).join("|")})(?: (${IDENTITY_PATTERN}))?$`);

/** Of the exact trimmed template pull line: `{ root, role, executionIdentity }` (`root` and `executionIdentity` null when absent); else null. */
export function parseRoleTemplatePullLine(command) {
  const match = typeof command === "string" ? TEMPLATE_PULL_RE.exec(command.trim()) : null;
  if (!match) return null;
  const [, root = null, role, executionIdentity = null] = match;
  if ((root !== null && hasDotDot(root)) || (executionIdentity !== null && IDENTITY_ROLES[executionIdentity[0]] !== role)) return null;
  return { root, role, executionIdentity };
}

// True only for a regular file; a missing path or any stat error is absent.
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// True only for a directory; a missing path or any stat error is absent.
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * True when the exact trimmed `command` is a root form of a pull line (`--repo-root <root>`), its root is safe and the
 * root holds the execution index entry `<root>/tmp/work-order-executions/<executionIdentity>.json` (the context pull and the
 * bound template pull), or the directory `<root>/tmp/work-order-executions` (the lookup form, which names no identity).
 * The plain lines are not matched here.
 */
export function isRootPullLineWithIndexEntry(command) {
  const context = parseRootContextPullLine(command);
  if (context) return isFile(executionIndexPath(`${context.root}/tmp`, context.executionIdentity));
  const template = parseRoleTemplatePullLine(command);
  if (template?.root == null) return false;
  return template.executionIdentity === null
    ? isDirectory(`${template.root}/tmp/work-order-executions`)
    : isFile(executionIndexPath(`${template.root}/tmp`, template.executionIdentity));
}

/** True when the exact trimmed `command` is a plain (no root prefix) template pull line. */
export const isPlainTemplatePullLine = (command) => parseRoleTemplatePullLine(command)?.root === null;
// The judge's read-only check of its own decision file, run before it hands back.
const JUDGE_DECISION_CHECK_RE = /^dev-loops-run scripts\/loop\/check-judge-decision\.mjs --file [\w.\/#-]*tmp\/gate-judge\/[\w.\/#-]+\.json$/;
export const isJudgeDecisionCheckLine = (command) => typeof command === "string" && JUDGE_DECISION_CHECK_RE.test(command.trim()) && !command.includes("..");
// The judge's read-only search path (issue 3092): `grep`, `rg`, `git show` and `git diff` with no shell
// metacharacter outside quotes, no expansion inside double quotes, and no flag that writes or runs a program.
const JUDGE_SEARCH_PREFIX_RE = /^(?:grep|rg|git show|git diff)(?: |$)/;
// Git accepts a unique long-option abbreviation, so deny every prefix of a denied name that is 3+ characters (`--out`, `--ext-dif`); a bare `--text` stays allowed.
const JUDGE_SEARCH_DENIED_LONG = ["output", "ext-diff", "textconv", "pre", "hostname-bin", "filter", "save-config"];
const hasDeniedLongFlag = (line) => [...line.matchAll(/(?:^|\s)--([^\s=]+)/g)].some(([, name]) => name.length >= 3 && name !== "text" && JUDGE_SEARCH_DENIED_LONG.some((denied) => denied.startsWith(name)));
// `git diff` only as a commit-to-commit form (a `a..b` range or two revisions): a worktree diff refreshes the index.
// Without `--` a second token may be a path, so each of two bare revisions must look like a revision.
const REVISION_RE = /^(?:[0-9a-f]{6,40}|HEAD|main|origin\/[\w.\/-]+)(?:[~^]\d*)*$/;
// A range is `a..b` or `a...b` with a revision on each side, so a path such as `agents/../agents` is not a range.
const isRange = (a) => { const sides = a.split(/\.\.\.?/); return sides.length === 2 && sides.every((s) => REVISION_RE.test(s)); };
// A diff option outside this list must be stuck as `--opt=value`: git may take the next token as its argument (`-S HEAD..HEAD`),
// which leaves no revision and runs an index-refreshing worktree diff.
const DIFF_NOARG_FLAG_RE = /^(?:-[pubwRMC]|-U\d+|--(?:no-ext-diff|no-textconv|patch|stat|numstat|shortstat|name-only|name-status|raw|summary|no-color|color|minimal|histogram|patience|check))$/;
function isCommitDiff(line) {
  if (!line.startsWith("git diff")) return true;
  const args = line.slice(8).replace(/['"]/g, "").trim().split(/\s+/).filter(Boolean);
  const end = args.indexOf("--");
  const front = end < 0 ? args : args.slice(0, end);
  if (front.some((a) => a.startsWith("-") && !a.includes("=") && !DIFF_NOARG_FLAG_RE.test(a))) return false;
  const revs = front.filter((a) => !a.startsWith("-"));
  return revs.some(isRange) || (revs.length === 2 && revs.every((a) => REVISION_RE.test(a)));
}
export function isJudgeSearchLine(command) {
  if (typeof command !== "string") return false;
  const line = command.trim();
  if (!JUDGE_SEARCH_PREFIX_RE.test(line) || hasDeniedLongFlag(line.replace(/['"]/g, "")) || /[\r\n]|\\"/.test(line) || !isCommitDiff(line)) return false;
  let quote = null;
  for (const ch of line) {
    if (quote) { if (ch === quote) quote = null; else if (quote === '"' && (ch === "$" || ch === "`")) return false; } else if (ch === "'" || ch === '"') quote = ch;
    else if (/[;&|<>(){}\\$`*?[]/.test(ch)) return false;
  }
  return quote === null;
}
const FIXER_IDENTITY_TOKEN_RE = /\bf\d+-[0-9a-f]{8}\b/;

/**
 * Of the exact trimmed sanctioned pull line: `{ executionIdentity }`; else null.
 */
export function parseSanctionedPullLine(command) {
  const match = typeof command === "string" ? SANCTIONED_WORK_ORDER_PULL_RE.exec(command.trim()) : null;
  if (!match) return null;
  return { executionIdentity: match[1] };
}

/** True when `command` references pull-work-order and carries a fixer execution identity token, in any shell segment. */
export const isFixerPullAttempt = (command) => typeof command === "string" && command.includes("pull-work-order") && FIXER_IDENTITY_TOKEN_RE.test(command);

/**
 * Decide whether a PreToolUse Bash command must be blocked by a dev-loop gate boundary.
 *
 * The `judge` agent (plugin-namespaced or bare) may run ONLY the plain or root-form sanctioned work-order pull, the plain or root template pull (`--role <role> <executionIdentity>`, `--role <role>`), the decision check and the read-only search commands (ADR 0269);
 * every other command, including test/build entrypoints, is denied fail-closed.
 *
 * The gated-command inventory — each command with its rationale inline at its check — lives in
 * `../loop/bash-gate-decisions.mjs`; `decideBashGateDeny` owns that shared inventory. This seam keeps
 * only its two Claude role boundaries above (the judge guard and the fixer pull-line boundary), and the
 * hook-computed gate evidence is passed through as `gatePassed`/`gateError`.
 *   - `gh pr merge` — blocked outright; use scripts/github/merge-pr.mjs. The rule and its gate
 *     evidence check (a clean draft_gate transition record + current-head pre_approval_gate,
 *     GATE-COMMENT-DRAFT-REQUIREMENTS in skills/docs/gate-review-comment-contract.md) live in the
 *     shared module.
 *   - `gh pr create`, `gh pr ready`, and the subagent raw-external-write guard — see the shared module.
 *
 * The hook computes `gatePassed`/`gateError` from the gate script appropriate to the command kind.
 *
 * @param {Object} params
 * @param {string} params.command - The Bash command string.
 * @param {string|null} [params.repoSlug] - Resolved owner/name of the cwd repo (null if unknown).
 * @param {string|null} [params.managedRepoSlug] - Resolved owner/name of the dev-loops-managed
 *   repo (the repo `inManagedContext` refers to), or null when the identity can't be resolved.
 * @param {boolean} [params.inManagedContext] - Whether the current repo is dev-loops-managed (a
 *   `.devloops` config exists at its root). Replaces the old hardcoded-slug `TARGET_REPO_SLUG`
 *   comparison so the guard suite applies in any managed consumer repo, not only mfittko/dev-loops.
 * @param {boolean} [params.gatePassed] - Whether the relevant gate evidence exists for the PR.
 * @param {string|null} [params.gateError] - Error detail when the gate guard could not run.
 * @param {string|null} [params.agentType] - Claude `agent_type` from the hook payload; non-null
 *   string inside a subagent, null in the main agent. Scopes the subagent-only predicates.
 * @param {boolean} [params.humanMergeOnly] - Effective repo `autonomy.humanMergeOnly` invariant
 *   (`resolveHumanMergeOnly`); when true, `gh pr merge` is refused actor-independently
 *   (STOP-HUMAN-MERGE-001), because the main agent is the actor that performs GitHub writes and a
 *   subagent-only deny would enforce nothing.
 * @param {boolean} [params.enforceCoordinator] - Strict mode for the COORDINATOR-VERIFY-BOUNDARY
 *   boundary, derived by the hook from `DEVLOOPS_COORDINATOR_READONLY=1` — the SAME flag that
 *   gates `decideCoordinatorWriteGuard`. Default fail-open (mirrors that boundary).
 * @param {{path: string, op: string, unresolvable: boolean, repoMutation?: boolean, existingFile?: boolean, gitDir?: boolean}[]} [params.shellWrites] - The command's
 *   shell write targets (`shellWriteTargets`), each classified by the hook against its cwd (OPS-EDITOR-TOOL-WRITES).
 * @param {boolean} [params.rootPullIndexed] - `isRootPullLineWithIndexEntry` of the command (with `.mts` script names read as `.mjs`); absent denies every root pull line.
 * @returns {HookDecision}
 */
export function decideBashGate({
  command,
  repoSlug = null,
  managedRepoSlug = null,
  inManagedContext = false,
  gatePassed = false,
  gateError = null,
  agentType = null,
  humanMergeOnly = false,
  enforceCoordinator = false,
  shellWrites = [],
  rootPullIndexed = false,
}) {
  const written = command;
  command = readScriptNames(command);
  if (normalizeAgentType(agentType) === JUDGE_AGENT_TYPE) {
    return parseSanctionedPullLine(command) || isPlainTemplatePullLine(command) || rootPullIndexed === true || isJudgeDecisionCheckLine(command) || isJudgeSearchLine(command) ? ALLOW : {
      decision: "deny",
      reason: withHookMarker("JUDGE_READ_BOUNDARY",
        "Judge read-only boundary (agents/judge.agent.md, ADR 0106): the judge may run only its " +
        "dispatched pull line, either `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>` or " +
        "`dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <executionIdentity>` (an absolute safe root that holds the execution index entry), run exactly as dispatched, " +
        "or the template pull of ADR 2482, `dev-loops-run scripts/github/pull-work-order.mjs --role <role> <executionIdentity>` (the role of the identity prefix) or `dev-loops-run scripts/github/pull-work-order.mjs --role <role>`, each also with the `--repo-root <root>` prefix, " +
        "alone, with no chaining, redirection or substitution, or `dev-loops-run scripts/loop/check-judge-decision.mjs --file tmp/gate-judge/<path>.json`. Read " +
        "files with `Read` (it accepts offset and limit), or search with read-only `grep`, `rg`, `git show` or `git diff`, with the pattern in single quotes (so `|` and `$` inside it pass), glob characters (`*`, `?`, `[`) only inside single quotes, `git diff` only as a range such as `origin/main...<headSha>` or two revisions, no redirection, pipe, chaining, substitution or write flag; read a PR worktree file with `Read` at its absolute path under the evidence read's `worktree:` line, or with `git show <headSha>:<path>` from your cwd without `-C`, because a git worktree shares one object store with its main checkout; `Read` reaches any file the search refuses; never run other shell, test or build commands."),
    };
  }
  // The fixer's binding is recorded only for the exact pull line (ADR 0107), so a modified one denies with the fix.
  // The plain template forms (ADR 2482) pass too, and so do the root forms anchored on an execution index entry (a loop in a second repository).
  if (normalizeAgentType(agentType) === FIXER_AGENT_TYPE && isFixerPullAttempt(command) && !parseSanctionedPullLine(command) && !isPlainTemplatePullLine(command) && rootPullIndexed !== true) {
    const identity = command.match(FIXER_IDENTITY_TOKEN_RE)[0];
    // Only the exact root shapes can be denied for their root alone; any other line was denied for how it was modified.
    const templatePull = TEMPLATE_PULL_RE.exec(command.trim());
    const rootDenied = SANCTIONED_ROOT_PULL_RE.test(command.trim()) || (Boolean(templatePull?.[1]) && templatePull[2] === FIXER_AGENT_TYPE);
    return {
      decision: "deny",
      reason: withHookMarker("FIXER_PULL_LINE",
        "Fixer pull boundary (agents/fixer.agent.md, ADR 0107): the fixer's grant binding is recorded only for the exact " +
        "dispatched pull line. Run the dispatched pull line again exactly as dispatched, alone, with no prefix, suffix, redirect, chaining or `cd` added to it. " +
        `It is \`dev-loops-run scripts/github/pull-work-order.mjs ${identity}\`, or the same line with \`--repo-root <root>\` ` +
        "(an absolute safe root with no `..` that holds the execution index entry). " +
        `Its template pull (ADR 2482) is \`dev-loops-run scripts/github/pull-work-order.mjs --role fixer ${identity}\`, run the same way; it also takes the dispatched \`--repo-root <root>\`.` +
        (rootDenied ? " The denied command carried a `--repo-root`: its root holds no execution index entry or has a `..` segment, so run the dispatched root form with the root it names." : "")),
    };
  }
  if (typeof command !== "string") {
    return ALLOW;
  }
  if (workerContextRole(agentType) && !parseSanctionedPullLine(command)
      && !isPlainTemplatePullLine(command) && rootPullIndexed !== true && isWorkerPullAttempt(command)) {
    return {
      decision: "deny",
      reason: withHookMarker("WORKER_PULL_LINE", "WORKER_PULL_LINE: Run the context and bound template pulls as printed, one command at a time."),
    };
  }

  // The harness-neutral deny rules (COORDINATOR-VERIFY-BOUNDARY, the actor-independent guard
  // rules, the human-merge invariant and the raw `gh pr create`/`merge`/`ready` refusals) live in
  // ../loop/bash-gate-decisions.mjs, so a second adapter can apply the identical decision instead of
  // copying the bodies. The judge and fixer checks above stay here: they key on Claude role
  // machinery with no equivalent outside this seam.
  const deny = decideBashGateDeny({
    command: written,
    role: agentType,
    repoSlug,
    managedRepoSlug,
    inManagedContext,
    humanMergeOnly,
    enforceCoordinator,
    shellWrites,
    readyGate: { passed: gatePassed, error: gateError },
  });
  return deny ? { decision: "deny", reason: deny.reason, ...(deny.kind && { kind: deny.kind }) } : ALLOW;
}

/**
 * Decide whether a PreToolUse Write/Edit must be blocked by the main-agent read-only boundary.
 *
 * Denies a repo-mutation write from the main agent and from unknown subagents (Explore, Plan,
 * an arbitrary Task agent). A run id (`DEVLOOPS_RUN_ID`) or the dev-loop agent type is
 * authorized. Worker agents (developer, fixer, quality, docs; bare name or the `dev-loops:`
 * namespace only) are authorized only when the target is inside a linked worktree
 * (`inLinkedWorktree`). A repo mutation is a target inside a repository working tree and not
 * gitignored; any path under a `.git` segment is also a repo mutation. Non-repo / gitignored
 * paths are always allowed. Strict enforcement is opt-in via `enforce` (the hook
 * derives it from `DEVLOOPS_MAIN_AGENT_READONLY=1`) so adopting the harness does not
 * retroactively break a repo's own interactive dev; default is fail-open.
 *
 * @param {Object} params
 * @param {string} params.filePath - Target file path.
 * @param {boolean} params.isRepoMutation - True if inside the repo working tree AND not gitignored.
 * @param {boolean} [params.enforce] - Strict mode (DEVLOOPS_MAIN_AGENT_READONLY=1).
 * @param {Record<string,string|undefined>} [params.env] - Environment (for the CA2 run id).
 * @param {string|null} [params.agentType] - Claude `agent_type` from the hook payload, if any.
 * @param {boolean} [params.inLinkedWorktree] - True when the target's repo is a linked worktree
 *   (`git rev-parse --git-dir` differs from `--git-common-dir`); default false denies workers.
 * @returns {HookDecision}
 */
export function decideWriteGuard({ filePath, isRepoMutation, enforce = false, env = {}, agentType = null, inLinkedWorktree = false }) {
  if (!enforce) {
    return ALLOW; // strict enforcement not enabled — fail open
  }
  if (!isRepoMutation) {
    return ALLOW; // non-repo or gitignored path (e.g. /tmp, tmp/) — allowed by the contract
  }
  // Authorized only inside the dev-loop subagent context: CA2 run id, the dev-loop agent type, or
  // a worker agent (developer/fixer/quality/docs) writing inside a LINKED worktree. A worker
  // matches only by bare name or the `dev-loops:` namespace; a worker targeting the main checkout,
  // a foreign-plugin namesake and any other subagent type are treated like the main agent and denied.
  if (resolveRunId(env) || agentType === DEV_LOOP_AGENT_TYPE || (inLinkedWorktree && isWorkerAgentType(agentType))) {
    return ALLOW;
  }
  return {
    decision: "deny",
    reason: withHookMarker("MAIN_AGENT_READONLY_BOUNDARY",
      `Main-agent read-only boundary: refusing to mutate repository path ${JSON.stringify(filePath)}. ` +
      "All repository mutations must flow through the dev-loop subagent. " +
      "See skills/docs/main-agent-contract.md."),
  };
}

/**
 * Decide whether a PreToolUse Write/Edit must be blocked by the coordinator→worker delegation
 * boundary — the INVERSE of `decideWriteGuard`, one level down. Under the Claude Code
 * harness a coordinator agent (Claude `agent_type` "dev-loop" or "gate-coordinator") acts as a delegating
 * COORDINATOR: it MUST NOT mutate TRACKED repo files directly — that work is delegated to a fresh
 * WORKER subagent (`developer`/`fixer`/`quality`/`docs`). `agent_type` is the only discriminator:
 * `DEVLOOPS_RUN_ID` does not distinguish coordinator from worker (the coordinator mints it and
 * propagates it to the workers it dispatches), so — unlike `decideWriteGuard` — this decider does
 * not key on run id at all.
 *
 * Denies only when ALL of: strict enforcement is on, the target is a tracked repo mutation, AND
 * the caller's `agent_type` is a coordinator's (`"dev-loop"` or `"gate-coordinator"`). Every other `agent_type` —
 * including `null` (the Pi main agent / an interactive Claude session with no subagent context,
 * which is `decideWriteGuard`'s boundary, not this one) and any worker role — is allowed here.
 * Strict enforcement is opt-in via `enforce` (the hook derives it from
 * `DEVLOOPS_COORDINATOR_READONLY=1`); default is fail-open, mirroring `decideWriteGuard`'s
 * adopt-safe precedent so enabling this boundary does not retroactively break a repo's own
 * interactive Claude Code dev.
 *
 * @param {Object} params
 * @param {string} params.filePath - Target file path.
 * @param {boolean} params.isRepoMutation - True if inside the repo working tree AND not gitignored.
 * @param {boolean} [params.enforce] - Strict mode (DEVLOOPS_COORDINATOR_READONLY=1).
 * @param {string|null} [params.agentType] - Claude `agent_type` from the hook payload, if any.
 * @returns {HookDecision}
 */
export function decideCoordinatorWriteGuard({ filePath, isRepoMutation, enforce = false, agentType = null }) {
  if (!enforce) {
    return ALLOW; // strict enforcement not enabled — fail open
  }
  if (!isRepoMutation) {
    return ALLOW; // non-repo or gitignored path (tmp/, the scratchpad, sanctioned ledger paths)
  }
  if (!isCoordinatorRole(agentType)) {
    return ALLOW; // not the coordinator — a worker subagent, or the main agent (the other boundary)
  }
  const reason = normalizeAgentType(agentType) === GATE_COORDINATOR_AGENT_TYPE
    ? `Coordinator write boundary: refusing to mutate repository path ${JSON.stringify(filePath)} as the gate ` +
      "coordinator. Tracked-file edits belong to the dev-loop coordinator; write only round artifacts " +
      "under tmp/ and return a typed observation (GATE-EXEC-GATE-COORDINATOR). See skills/docs/main-agent-contract.md."
    : `Coordinator→worker delegation boundary: refusing to mutate repository path ${JSON.stringify(filePath)} as the ` +
      "dev-loop coordinator. Delegate this tracked-file edit to a fresh worker subagent (developer/fixer/" +
      "quality/docs) instead of writing it directly. See skills/docs/main-agent-contract.md.";
  return { decision: "deny", reason: withHookMarker("COORDINATOR_DELEGATION_BOUNDARY", reason) };
}

const JUDGE_VERDICT_FILES = new Set(["judge-verdict.json", "spec-authority-verdict.json"]);

/**
 * The round's root of a judge verdict target in the emitter layout
 * `<root>/tmp/gate-judge/<repo slug>/pr-<n>/<gate>-<head sha>/<executionIdentity>/<verdict file>`: the path seven
 * segments above the file, when the two segments after it are `tmp` and `gate-judge`. Null for any other shape.
 * A pure path read; the caller checks the root and the index entry.
 */
export function judgeVerdictRoot(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.startsWith("/")) return null;
  const parts = targetPath.split("/");
  const n = parts.length;
  return n > 8 && parts[n - 7] === "tmp" && parts[n - 6] === "gate-judge" ? parts.slice(0, n - 7).join("/") : null;
}

/** True for a verdict file in the emitter layout whose root is safe and holds the execution index entry of the judge identity in the path. */
export function isIndexedEmitterVerdict(targetPath) {
  const root = judgeVerdictRoot(targetPath);
  if (root === null || !SAFE_ROOT_RE.test(root) || hasDotDot(root)) return false;
  const parts = targetPath.split("/").slice(1);
  const identity = parts.at(-2);
  return !parts.some((s) => s === "" || s === "." || s === "..") && JUDGE_VERDICT_FILES.has(parts.at(-1))
    && EXECUTION_IDENTITY_RE.test(identity) && identity[0] === IDENTITY_PREFIX.judge
    && isFile(executionIndexPath(`${root}/tmp`, identity));
}

/**
 * Decide whether a PreToolUse Write/Edit/NotebookEdit by the read-only `judge` agent must be
 * denied (ADR 0106, agents/judge.agent.md tool boundary). The judge may write its two
 * verdict files in a round directory under one of `gateJudgeRoots`. Any other target could
 * plant code that the sanctioned `dev-loops-run` pull line then executes, or overwrite a
 * verdict outside the checkouts the pull scans.
 *
 * `targetPath` is the hook's realpath-normalized absolute target (symlinks, `..`, relative
 * paths and trailing slashes already resolved). `gateJudgeRoots` are the realpath-normalized
 * `<checkout>/tmp/gate-judge` roots of the repo's listed checkouts (the emitter's and pull's
 * tmp roots). `symlinked` is true when the literal target or an existing path between it and
 * its root is a symlink (a dangling one survives realpath). The judge may also write a verdict file in the
 * emitter layout (see `judgeVerdictRoot`) when its root is safe and holds the identity's execution index entry. A missing, relative or unnormalized
 * path or a symlinked target denies fail-closed, and an empty root list denies every target
 * outside the emitter layout. Every non-judge agent is
 * allowed here (the other boundaries apply).
 *
 * @param {Object} params
 * @param {string|null} [params.agentType] - Claude `agent_type` from the hook payload.
 * @param {string|null} [params.targetPath] - Realpath-normalized absolute target path.
 * @param {string[]} [params.gateJudgeRoots] - Realpath-normalized allowed gate-judge roots.
 * @param {boolean} [params.symlinked] - The target path crosses a symlink under its root.
 * @param {boolean} [params.layoutVerdictIndexed] - `isIndexedEmitterVerdict(targetPath)`; absent denies every target outside the listed roots.
 * @returns {HookDecision}
 */
export function decideJudgeWriteGuard({ agentType = null, targetPath = null, gateJudgeRoots = [], symlinked = false, layoutVerdictIndexed = false }) {
  if (normalizeAgentType(agentType) !== JUDGE_AGENT_TYPE) return ALLOW;
  const root = typeof targetPath === "string" && targetPath.startsWith("/")
    ? gateJudgeRoots.find((r) => typeof r === "string" && r.startsWith("/") && targetPath.startsWith(`${r}/`)) : undefined;
  const segments = root ? targetPath.slice(root.length + 1).split("/") : [];
  const allowed = !symlinked && segments.length >= 2 && !segments.some((s) => s === "" || s === "." || s === "..")
    && JUDGE_VERDICT_FILES.has(segments.at(-1));
  return allowed || (!symlinked && layoutVerdictIndexed === true) ? ALLOW : {
    decision: "deny",
    reason: withHookMarker("JUDGE_WRITE_BOUNDARY",
      `Judge write boundary (agents/judge.agent.md, ADR 0106): refusing to write ${JSON.stringify(targetPath)}. ` +
      "The judge writes only its judge-verdict.json and spec-authority-verdict.json at the outputRefs its " +
      "pulled work order names under a checkout's tmp/gate-judge/, or in the emitter layout " +
      "<root>/tmp/gate-judge/<repo slug>/pr-<n>/<gate>-<head sha>/<executionIdentity>/ when the safe root <root> holds that identity's execution index entry, never through a symlink."),
  };
}

/**
 * Env var that authorizes a deliberate main-checkout mutation while a worktree
 * cycle is active. Reuses the existing default-branch-guard override
 * (`DEVLOOPS_ALLOW_MAIN`, GUARD_OVERRIDE_ENV) — both mean "I intend to operate on
 * the primary checkout on purpose" — so the operator surface stays one flag.
 */
export const WORKTREE_CHECKOUT_GUARD_OVERRIDE_ENV = "DEVLOOPS_ALLOW_MAIN";

/**
 * Decide whether a PreToolUse Write/Edit is a WRONG-CHECKOUT mutation: the call
 * context is operating inside a linked worktree (the active cycle worktree) but
 * the target resolves to a TRACKED file in the MAIN checkout instead of that
 * worktree.
 *
 * After `ensure-worktree.mjs` establishes an isolated worktree for a cycle, an
 * absolute-path `Edit`/`Write` that names the main-checkout copy of a source
 * file lands the change on the wrong checkout — silently, until a `git status`
 * in the worktree turns up empty (observed in practice: six edits hit main
 * before a self-caught restore). This guard catches that before it reaches a commit.
 *
 * The "active worktree" is anchored to the CALL CONTEXT's cwd, not to a durable
 * marker: this repo accumulates many stale `tmp/worktrees/` worktrees, so "a
 * worktree exists" cannot mean "a cycle is active". The worktree that CONTAINS
 * cwd is the one this context is driving; a write escaping it into main is the
 * wrong-checkout mistake.
 *
 * The hook resolves the facts (via the shared `worktree-guard.mjs` primitives)
 * and passes booleans so this decider stays pure and unit-testable:
 * - `activeWorktreeRoot`: the listed worktree root containing cwd, or null when
 *   cwd is not inside any worktree (no active cycle context — AC3).
 * - `isTargetUnderActiveWorktree`: the target resolves inside that worktree (a
 *   legitimate in-worktree edit — AC2).
 * - `isMainCheckoutTracked`: the target resolves under the main checkout AND is
 *   a tracked (non-gitignored) file. The hook sets this true when the status is
 *   UNRESOLVABLE (e.g. `git check-ignore` errored) so an ambiguous context fails
 *   safe rather than silently allowing a wrong-checkout write (AC4).
 * - `allowMainCheckout`: the deliberate-override signal (`DEVLOOPS_ALLOW_MAIN=1`)
 *   for an intended main-checkout edit (AC3).
 *
 * @param {Object} params
 * @param {string} params.filePath - Target file path (as supplied to the tool).
 * @param {string|null} [params.activeWorktreeRoot] - Listed worktree root containing cwd, or null.
 * @param {boolean} [params.isTargetUnderActiveWorktree] - Target is inside the active worktree.
 * @param {boolean} [params.isMainCheckoutTracked] - Target is a tracked main-checkout file (or unresolvable).
 * @param {boolean} [params.allowMainCheckout] - Deliberate override (DEVLOOPS_ALLOW_MAIN=1).
 * @param {string|null} [params.suggestedWorktreePath] - The worktree-local path the write should target.
 * @returns {HookDecision}
 */
export function decideWorktreeCheckoutGuard({
  filePath,
  activeWorktreeRoot = null,
  isTargetUnderActiveWorktree = false,
  isMainCheckoutTracked = false,
  allowMainCheckout = false,
  suggestedWorktreePath = null,
}) {
  // No active worktree context — this is the main checkout / orchestrator / a
  // consumer repo's own interactive dev. A main-checkout edit is intended here
  // (AC3). Also the only path that runs for repos never using dev-loop worktrees.
  if (!activeWorktreeRoot) {
    return ALLOW;
  }
  // Deliberate, operator-authorized main-checkout write during an active cycle (AC3).
  if (allowMainCheckout) {
    return ALLOW;
  }
  // Legitimate in-worktree edit — no false positive (AC2).
  if (isTargetUnderActiveWorktree) {
    return ALLOW;
  }
  // Outside the active worktree AND not a tracked main-checkout file: a scratch
  // path (/tmp), a gitignored path, another worktree's file, or outside the repo
  // entirely — none is the wrong-checkout mistake this guard exists to catch.
  if (!isMainCheckoutTracked) {
    return ALLOW;
  }
  // A worktree cycle is active and the target is a tracked main-checkout file
  // (or an unresolvable/ambiguous context that fails safe — AC4). This is a
  // wrong-checkout mutation (AC1).
  const fix = suggestedWorktreePath
    ? ` Edit the worktree copy instead: ${JSON.stringify(suggestedWorktreePath)}.`
    : "";
  return {
    decision: "deny",
    reason: withHookMarker("WORKTREE-WRONG-CHECKOUT-GUARD",
      `WORKTREE-WRONG-CHECKOUT-GUARD: wrong-checkout mutation blocked — a worktree cycle is active ` +
      `(${JSON.stringify(activeWorktreeRoot)}) but this Write/Edit targets the MAIN checkout's non-gitignored file ` +
      `${JSON.stringify(filePath)}.${fix} A file mutation that lands on the main checkout while a worktree is ` +
      "active is silently lost from the branch. Set DEVLOOPS_ALLOW_MAIN=1 only for a deliberate " +
      "main-checkout edit. See skills/docs/worktree-guidance.md."),
  };
}

/**
 * Env var that exempts an interactive session awaiting commit authorization from the
 * SubagentStop uncommitted-work guard.
 *
 * An opt-in signal set by the operator or the interactive coordination path
 * (`DEVLOOPS_COMMIT_AUTH_PENDING=1`) when intentionally holding uncommitted work pending
 * operator commit authorization — consistent with the operator-set `DEVLOOPS_*` env vars in
 * this repo (`DEVLOOPS_MAIN_AGENT_READONLY`, `DEVLOOPS_ALLOW_MAIN`, `DEVLOOPS_SUBAGENT_AVAILABLE`),
 * which are environment/operator signals rather than values written by a code path. A
 * non-interactive (dispatched) subagent leaves it unset, so its commit-before-exit obligation
 * stays enforced.
 */
export const DEVLOOPS_COMMIT_AUTH_PENDING_VAR = "DEVLOOPS_COMMIT_AUTH_PENDING";

/**
 * Subagent roles whose Bash and write surface is restricted to read-only work. The Pi read-only
 * gate role mapping mirrors this list.
 */
export const READONLY_SUBAGENT_ROLES = rolesWith("readOnly");

/** Editing roles that must commit their own work before exit; every other non-empty string agent type gets the advisory allow. */
const EDITING_SUBAGENT_ROLES = rolesWith("edits");

/**
 * Decide whether a SubagentStop must be blocked because the subagent's worktree has
 * uncommitted changes.
 *
 * `scripts/loop/cleanup-worktree.mjs` removes a worktree with `git worktree remove --force` for its
 * `--issue`, `--pr` and `--path` selectors, so uncommitted changes are destroyed with no warning.
 * The `--branch` path that `merge-pr.mjs` uses does not force, and git skips a dirty worktree there.
 * `LOCAL-COMMIT-BEFORE-EXIT` existed only as prose. This decider makes it mechanical: refuse the first stop of a
 * sequence when `git status --porcelain` of a cwd under `tmp/worktrees/` or `editedDirty` is non-empty, unless the
 * session is an interactive one awaiting commit authorization (exempt). With both sources clean (a git error
 * counts as clean) the stop is allowed.
 *
 * The editing roles in `EDITING_SUBAGENT_ROLES` stay enforced: an editing
 * sub-delegate commits its own work before exit (`LOCAL-COMMIT-BEFORE-EXIT`); there is no
 * sanctioned "orchestrator owns the commit" split. The removed
 * `DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT` env-var exemption deadlocked such a role under a
 * task-scoped no-commit instruction whenever the orchestrator could not set a per-dispatch env
 * var (the Claude harness): the hook demanded a commit the session then denied, then re-blocked
 * the exit. The contract disallows the edit-here/commit-there split.
 * An orchestrator that wants one consolidated commit performs the edits itself.
 *
 * Pure and side-effect free. The hook script gathers `cwd` and the `git status --porcelain`
 * output and calls this; the block decision is surfaced via exit code 2 + plain-text stderr by the
 * hook (the SubagentStop contract differs from PreToolUse's `permissionDecision` form).
 *
 * @param {Object} params
 * @param {string|undefined} params.cwd - Current working directory; a non-string value skips
 *   only the cwd porcelain check (`editedDirty` still applies) — the decider is fail-safe.
 * @param {string|undefined} params.porcelain - Raw `git status --porcelain` output; a non-string
 *   or empty value is treated as clean (allow) — the decider is fail-safe.
 * @param {boolean} [params.pendingCommitAuthorization] - True when the interactive session is
 *   awaiting commit authorization (exempt) — derived by the hook script from the
 *   `DEVLOOPS_COMMIT_AUTH_PENDING=1` opt-in env signal.
 * @param {string|null} [params.agentType] - Claude `agent_type` from the SubagentStop payload;
 *   only an editing role (`EDITING_SUBAGENT_ROLES`) or a null, missing or empty value is blocked; any other
 *   string role (judge, review, refiner, Explore, ...) gets the advisory allow, because a role that
 *   cannot or must not commit would otherwise loop with no exit.
 * @param {string[]} [params.editedDirty] - Dirty lines (each carrying its worktree root) of the paths the
 *   subagent edited through absolute paths, from the transcript; independent of the cwd scope (`LOCAL-COMMIT-BEFORE-EXIT`).
 * @param {boolean} [params.stopHookActive] - Payload `stop_hook_active`; the second stop of a
 *   sequence is allowed with an advisory that lists the dirty paths of both sources.
 * @returns {HookDecision}
 */
export function decideSubagentStopGuard({ cwd, porcelain, pendingCommitAuthorization = false, agentType = null, editedDirty = [], stopHookActive = false }) {
  if (pendingCommitAuthorization) {
    return ALLOW;
  }
  const toLines = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean);
  // The cwd scope gates only the cwd porcelain; `editedDirty` holds dirty lines (each with its worktree root)
  // of the paths the subagent edited through absolute paths (`LOCAL-COMMIT-BEFORE-EXIT`).
  const cwdDirty = typeof cwd === "string" && isUnderWorktreePath(cwd) && typeof porcelain === "string" ? toLines(porcelain) : [];
  const edited = Array.isArray(editedDirty) ? editedDirty.filter((l) => typeof l === "string" && l.trim() !== "") : [];
  if (cwdDirty.length === 0 && edited.length === 0) {
    return ALLOW;
  }
  // Allowlist: only an editing role (or a null, missing or empty agentType, fail closed) is blocked. Any other
  // string role cannot or must not commit, so this pending edit is foreign — the ORCHESTRATOR that
  // dispatched the pass owns it. Allow the stop with an advisory; the guard still fires on the
  // orchestrator's own (editing) stop.
  const role = typeof agentType === "string" ? normalizeAgentType(agentType).trim() : "";
  if (role !== "" && !EDITING_SUBAGENT_ROLES.includes(role)) {
    return {
      decision: "allow",
      advisory: true,
      reason:
        `LOCAL-COMMIT-BEFORE-EXIT exempt for non-editing role "${String(agentType).replace(/\s+/g, " ")}": the worktree has ` +
        "uncommitted changes, but this role does not author commits for work it did not " +
        "create. This pending edit is foreign — the ORCHESTRATOR that dispatched this pass owns it " +
        "and is responsible for committing it before its own stop.",
    };
  }
  // The refusal reason is fed back to the stopping subagent as context, so its path
  // enumeration is capped:an unbounded list on a very dirty worktree produces a
  // multi-megabyte reason that consumers truncate or choke on, burying the one
  // actionable line. The "Dirty paths (N):" header always carries the full
  // dirty count; the trailing "… and X more" line (when present) carries the
  // remaining count past the cap, not the full total.
  const MAX_LISTED_DIRTY_PATHS = 50;
  const listPaths = (paths) => {
    const lines = paths.slice(0, MAX_LISTED_DIRTY_PATHS).map((p) => "  " + p);
    if (paths.length > MAX_LISTED_DIRTY_PATHS) {
      lines.push(`  … and ${paths.length - MAX_LISTED_DIRTY_PATHS} more (run \`git status --porcelain\` in each listed worktree for the full list)`);
    }
    return lines.join("\n");
  };
  const dirty = [...cwdDirty, ...edited];
  // Both sources block once per stop sequence: a second stop (`stop_hook_active`) is allowed with an
  // advisory, so foreign changes or a denied `git commit` leave an exit (`LOCAL-COMMIT-BEFORE-EXIT`).
  if (stopHookActive === true) {
    return {
      decision: "allow",
      advisory: true,
      reason: `LOCAL-COMMIT-BEFORE-EXIT: uncommitted changes remain on a continued stop (\`stop_hook_active\`); allowing this stop. Dirty paths (${dirty.length}):\n` +
        dirty.map((p) => "  " + p).join("\n"),
    };
  }
  return {
    decision: "block",
    reason: withHookMarker("LOCAL-COMMIT-BEFORE-EXIT",
      "LOCAL-COMMIT-BEFORE-EXIT: the worktree has uncommitted changes — refusing subagent exit. " +
      "Committing prevents data loss when the worktree is removed. Commit your work before stopping. " +
      "Move a scratch file you created into tmp/ or delete it. " +
      `Dirty paths (${dirty.length}):\n` +
      listPaths(dirty)),
  };
}

/** The editing fixer agent: its repo mutations need a current pulled work order (ADR 0106, 0107). */
export const FIXER_AGENT_TYPE = "fixer";
export const WORKER_CONTEXT_ROLES = rolesWith("contextPull");
/** A dev-loops implementation worker by bare name or the plugin's own namespace. */
export function workerContextRole(agentType) {
  const role = normalizeAgentType(agentType);
  return isWorkerAgentType(agentType) && WORKER_CONTEXT_ROLES.includes(role) ? role : null;
}
const WORK_ORDER_PULL_SCRIPT = /(?:^|\/)pull-work-order\.mjs$/;

function runsPullScript(head, args) {
  if (head === "pull-work-order.mjs") return true;
  if (!["dev-loops-run", "node", "bun"].includes(head)) return false;
  // An expansion before the script can supply options or disappear entirely.
  const possiblePull = () => args.some((value) => WORK_ORDER_PULL_SCRIPT.test(value));
  if (head === "dev-loops-run") {
    const index = args[0] === "--repo-root" ? 2 : args[0]?.startsWith("--repo-root=") ? 1 : 0;
    if (args.slice(0, index + 1).some((arg) => arg.includes("$"))) return possiblePull();
    return WORK_ORDER_PULL_SCRIPT.test(args[index]);
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.includes("$")) return possiblePull();
    if (head === "node" && (arg === "--check" || arg === "-c")) return false;
    if (head === "bun" && arg === "run") continue;
    const option = /^(?:--require|-r|--import|--loader|--experimental-loader|--env-file|--conditions|--cwd|--preload)(?:=(.*))?$/s.exec(arg);
    if (option) {
      if (WORK_ORDER_PULL_SCRIPT.test(option[1] ?? args[++i])) return true;
      continue;
    }
    if (!arg.startsWith("-")) return WORK_ORDER_PULL_SCRIPT.test(arg);
    // Unknown options may consume the next word. Keep potential pulls guarded.
    if (!/^(?:--|--no-warnings|--enable-source-maps|--trace-warnings)$/.test(arg)) {
      return possiblePull();
    }
  }
  return false;
}

/** Normalize shell words only to recognize an attempt. Authorization still uses the original exact line. */
function isWorkerPullAttempt(command) {
  const matches = (segments) => segments.some(({ words }) => {
    const argv = words.filter(({ op }) => !op).map(({ value }) => value);
    // Keep each shell word in one slot while stripping wrappers, including quoted paths.
    const masked = argv.map((arg) => arg.replace(/\s/g, "_") || "_").join(" ");
    const [head, ...rest] = stripLeadingWrappers(masked.replace(/^\(+/, "")).split(/\s+/);
    const args = argv.slice(argv.length - rest.length);
    if (runsPullScript(head, args)) return true;
    if (head === "eval" && isWorkerPullAttempt(args.join(" "))) return true;
    if (/^(?:ba|da|k|z)?sh$/.test(head)) {
      const flag = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$|^--command$/.test(arg));
      if (flag >= 0 && args[flag + 1] && isWorkerPullAttempt(args[flag + 1])) return true;
    }
    return words.some(({ subs }) => subs.some(({ segments: children }) => matches(children)));
  });
  const { segments, ticks } = tokenizeShellCommand(command);
  return matches(segments) || ticks.some((tick) => isWorkerPullAttempt(tick.slice(1, -1)));
}

const isInsidePath = (p, root) => p === root || p.startsWith(`${root}/`);
/** True when checkout-relative `rel` is under one of a grant's `allowedPaths` (segment prefix). */
const inAllowedPaths = (rel, allowedPaths) => Array.isArray(allowedPaths) && allowedPaths.some((p) => p === "." || rel === p || rel.startsWith(`${p}/`));

// ADR 3961: every grant deny names why a bound receipt granted less than a full grant, in one form for every worker role.
const droppedGrantsText = (dropped) => dropped.length === 0 ? ""
  : ` Dropped grants: ${dropped.map((d) => `${d.executionIdentity ?? "(no execution identity)"}: ${d.reason}`).join(" | ")}.`;

/** A worker's pulled context grants its branch; fixer path and output grants are handled separately. */
export function decideWorkerWriteGuard({ agentType, targetPath, symlinked = false, checkouts = [], grants = [], dropped = [] }) {
  if (!workerContextRole(agentType)) return ALLOW;
  const deny = (why) => ({
    decision: "deny",
    reason: withHookMarker("WORKER_NO_GRANT", `WORKER_NO_GRANT: ${why}. Run the exact dispatched context pull, then its first required read, the bound role-template pull. Both must be pulled by this agent for the target branch.${droppedGrantsText(dropped)}`),
  });
  if (typeof targetPath !== "string" || !targetPath.startsWith("/") || symlinked || !checkouts.length) {
    return deny("the target must be an absolute path without symlinks and the checkout list must resolve");
  }
  const checkout = checkouts.filter((entry) => isInsidePath(targetPath, entry.root)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!checkout) return ALLOW;
  if (checkout === checkouts[0] && isInsidePath(targetPath, `${checkout.root}/tmp`)) return deny("the main checkout's tmp/ holds protected workflow evidence");
  return grants.some(({ branch }) => branch === checkout.branch) ? ALLOW : deny(`no current work-order pull grants branch ${JSON.stringify(checkout.branch)}`);
}

/**
 * Decide whether a PreToolUse Write/Edit by the `fixer` agent must be denied (ADR 0107,
 * agents/fixer.agent.md). A fixer mutates only inside the mutation authority of a CURRENT
 * work-order pull: its outputRef, or a file under one of the grant's `allowedPaths` in a
 * checkout of the grant's branch. A target outside every listed checkout is scratch space,
 * never a repo mutation. A valid pull never widens authority: another branch, another path
 * and every path under the main checkout's tmp/ except the outputRef stay denied.
 *
 * `targetPath` is the hook's realpath-normalized absolute target. `checkouts` are the repo's
 * listed checkouts `[{ root, branch }]` (realpath-normalized roots, bare branch names), main
 * checkout first. `grants` are `[{ branch, allowedPaths, outputRef }]` for current fixer pulls; a stale pull keeps
 * its outputRef with empty `allowedPaths` (ADR 3961). `dropped` are `[{ executionIdentity, reason }]`, appended to every deny.
 * `symlinked` is true when the literal target crosses a dangling symlink or one that resolves
 * into a checkout. A missing or relative target, a symlinked target or an empty checkout list
 * denies fail-closed. Every non-fixer agent is allowed here (the other boundaries apply).
 *
 * @param {Object} params
 * @param {string|null} [params.agentType] - Claude `agent_type` from the hook payload.
 * @param {string|null} [params.targetPath] - Realpath-normalized absolute target path.
 * @param {boolean} [params.symlinked] - The literal target crosses a guarded symlink.
 * @param {{ root: string, branch: string|null }[]} [params.checkouts] - Listed checkouts, main first.
 * @param {{ branch: string, allowedPaths: string[], outputRef: string }[]} [params.grants] - Current pull grants.
 * @param {{ executionIdentity: string|null, reason: string }[]} [params.dropped] - Why a bound receipt granted less than a full grant, or, with a null executionIdentity, the not_bound entry recorded when no receipt binds the agent.
 * @returns {HookDecision}
 */
export function decideFixerWriteGuard({ agentType = null, targetPath = null, symlinked = false, checkouts = [], grants = [], dropped = [] }) {
  if (normalizeAgentType(agentType) !== FIXER_AGENT_TYPE) return ALLOW;
  const droppedText = droppedGrantsText(dropped);
  /** @returns {HookDecision} */
  const deny = (why, denyId = "FIXER_MUTATION_BOUNDARY") => ({
    decision: "deny",
    reason: withHookMarker(denyId,
      `Fixer mutation boundary (agents/fixer.agent.md, ADR 0107): refusing to write ${JSON.stringify(targetPath)}: ${why}. ` +
      "Run the dispatched `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>` line first. " +
      `A fixer writes only its work order's outputRef and files under mutationAuthority.allowedPaths in a checkout of mutationAuthority.branch.${droppedText}`),
  });
  if (typeof targetPath !== "string" || !targetPath.startsWith("/")) return deny("the target path is missing or relative");
  if (symlinked) return deny("the target crosses a symlink");
  const roots = checkouts.filter((c) => typeof c?.root === "string" && c.root.startsWith("/"));
  if (roots.length === 0) return deny("no listed checkout could be resolved");
  if (grants.some((g) => g?.outputRef === targetPath)) return ALLOW;
  // The most specific checkout owns the target (linked worktrees nest under the main checkout).
  const checkout = roots.filter((c) => isInsidePath(targetPath, c.root)).sort((a, b) => b.root.length - a.root.length)[0];
  if (!checkout) return ALLOW;
  if (checkout === roots[0] && isInsidePath(targetPath, `${roots[0].root}/tmp`)) {
    return deny("the main checkout's tmp/ (work-order evidence and plans) is never fixer-writable beyond the outputRef");
  }
  const rel = targetPath === checkout.root ? "." : targetPath.slice(checkout.root.length + 1);
  const granted = grants.some((g) => typeof g?.branch === "string" && g.branch === checkout.branch && inAllowedPaths(rel, g.allowedPaths));
  if (granted) return ALLOW;
  return deny(grants.length === 0
    ? "no current fixer work-order pull grants a mutation authority. A pull line run with a prefix, suffix, redirect or `cd` records no grant; run the exact dispatched pull line again, alone. " +
      "Pull the context first (`dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`), then its role template (`dev-loops-run scripts/github/pull-work-order.mjs --role fixer <executionIdentity>`), the first required read of a context that pins one; each is a separate call. " +
      "The coordinator emits the work order and dispatches its pointer: `dev-loops-run scripts/loop/emit-fixer-work-order.mjs` with `--act-list-file <path> --gate <gate>`, `--threads-file <path>`, `--review-id <review node id>` or `--ci-file <path>`"
    : `no current pull grants path ${JSON.stringify(rel)} on branch ${JSON.stringify(checkout.branch)}`,
  grants.length === 0 ? "FIXER_NO_GRANT" : "FIXER_MUTATION_BOUNDARY");
}

const GATE_ROUND_CHILD_ROLES = new Set(rolesWith("gateChild"));
const MAIN_SESSION_REVIEW_FORM = "run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review` and dispatch its printed `dispatchPayload` unchanged to the `dev-loop` coordinator";
const MAIN_SESSION_FIXER_FORM = POLICY_HOOK_COMPLIANT_FORMS.MAIN_AGENT_FIXER_VIA_COORDINATOR;
// A gate unit is reachable only through its work-order ref or execution identity, so a dev-loop or main-session `review` or `judge` prompt
// that names `pull-work-order` and carries either token marks a gate dispatch, whatever the flag order, `=` form,
// quoting or wrapping. A prose pre-PR brief may quote a token but runs no pull. ponytail: a shape gate; a ref or identity assembled from
// shell variables at runtime evades it, and the digest-verified pull stays the integrity boundary.
const GATE_UNIT_TOKEN_RE = new RegExp(`\\b(?:review|judge|fixer):[\\w.-]+\\/[\\w.-]+#\\d+:|\\b${IDENTITY_PATTERN}\\b`);
// The exact `buildDispatchPointer` text (scripts/github/_work-order-protocol.mjs) around the pull line,
// with an optional `--repo-root <root>`; the identity prefix names the role.
const DISPATCH_POINTER_RE = new RegExp(`^Run \`dev-loops-run (?:--repo-root (?<root>${SAFE_ROOT_PATTERN}) )?scripts/github/pull-work-order\\.mjs (?<id>${IDENTITY_PATTERN})\`; follow its printed work order exactly\\. Exit 1: report its JSON verbatim, stop\\.$`);
const IDENTITY_PREFIX = Object.fromEntries(Object.entries(IDENTITY_ROLES).map(([prefix, role]) => [role, prefix]));
// Surrounding whitespace is ignored (a relayed prompt often gains a trailing newline); any other difference stays denied.
const hasPointerShape = (text, role) => {
  const groups = DISPATCH_POINTER_RE.exec(text.trim())?.groups;
  return Boolean(groups) && groups.id[0] === IDENTITY_PREFIX[role] && !hasDotDot(groups.root ?? "");
};
const isDispatchPointer = (prompt, role) =>
  typeof prompt === "string" && Buffer.byteLength(prompt) <= DISPATCH_POINTER_MAX_BYTES && hasPointerShape(prompt, role);

// The standalone `review` gate runs no gate-coordinator judge phase: the dev-loop agent itself dispatches that
// gate's judge (skills/review/SKILL.md Phase 3.5), and it also dispatches the thread-mode judge outside any gate round
// (EXTERNAL-REVIEW-JUDGE-BEFORE-FIX) and the triage judge of an issue (ARTIFACT-TRIAGE-START-ORDER). Only an exact emitted judge
// pointer whose work-order ref names `review`, `external_threads` or `issue_triage` is exempt; the short pointer carries no ref, so the caller resolves it through the execution index (ADR 0267,
// amends ADR 0179) and passes it as `judgeWorkOrderRef`. Lifecycle-gate and unresolved judge dispatches stay denied.
const isStandaloneReviewJudgePointer = (prompt, judgeWorkOrderRef) =>
  isDispatchPointer(prompt, "judge") && typeof judgeWorkOrderRef === "string" && /^judge:[^ ]+#\d+:(?:review|external_threads|issue_triage):/.test(judgeWorkOrderRef);

// Deny-reason diagnostic: which check failed, never more than 120 prompt characters (JSON-escaped).
const dispatchDiagnostic = (prompt, role, judgeWorkOrderRef) => {
  const text = typeof prompt === "string" ? prompt : "";
  const bytes = Buffer.byteLength(text);
  const parts = [`received ${bytes} bytes (cap ${DISPATCH_POINTER_MAX_BYTES})`, `pointer shape after trim: ${hasPointerShape(text, role) ? "match" : "no match"}`];
  if (role === "judge") {
    const gate = typeof judgeWorkOrderRef === "string" ? /^judge:[^ ]+#\d+:([a-z_]+):/.exec(judgeWorkOrderRef)?.[1] : null;
    parts.push(gate ? `execution index resolved to gate ${gate}` : "execution identity not resolved through the execution index");
  }
  return ` Diagnostic: ${parts.join("; ")}; prompt starts ${JSON.stringify(text.slice(0, 120))}.`;
};

/**
 * Decide whether a PreToolUse Agent/Task dispatch must be denied (GATE-EXEC-GATE-COORDINATOR,
 * ADRs 0112, 0116 and 3876). The dev-loop coordinator dispatches no `judge` agent except the emitted standalone review-gate, thread-mode (`external_threads`) or triage-mode (`issue_triage`) judge pointer, and never
 * dispatches a `review` agent whose prompt carries a `pull-work-order` invocation with a work-order ref or execution identity, in any flag order or wrapping; its prose-briefed pre-PR
 * `review` dispatches are allowed. The `gate-coordinator` agent dispatches only
 * `review` and `judge`, each with the emitted `dispatchPrompt` byte for byte. The main session
 * (no `agent_type`) may not dispatch a `review` or `judge` whose prompt pulls a gate work order
 * (ADR 3876, amends ADR 0112); its prose-briefed dispatches are allowed. The main session may dispatch a `fixer` or `dev-loops:fixer` only with an emitted fixer dispatch pointer; any other prompt is denied with `MAIN_AGENT_FIXER_VIA_COORDINATOR`. Every other caller is allowed.
 *
 * @param {Object} params
 * @param {string|null} [params.callerAgentType] - Hook payload `agent_type` of the caller.
 * @param {string|null} [params.targetAgentType] - `tool_input.subagent_type` of the dispatch.
 * @param {string|null} [params.prompt] - `tool_input.prompt` of the dispatch.
 * @param {string|null} [params.judgeWorkOrderRef] - The judge pointer's `workOrderRef`, resolved through the execution index; absent when the identity has no entry.
 * @param {string|null} [params.agentOverrides] - `DEVLOOPS_AGENT_OVERRIDES` (comma-separated roles rendered by the launcher).
 * @returns {HookDecision}
 */
export function decideAgentDispatch({ callerAgentType = null, targetAgentType = null, prompt = null, agentOverrides = null, judgeWorkOrderRef = null }) {
  // A launcher-rendered CLI agent replaces only the bare role name, so a namespaced dispatch would bypass it.
  if (typeof targetAgentType === "string" && targetAgentType.startsWith("dev-loops:") && typeof agentOverrides === "string") {
    const bare = normalizeAgentType(targetAgentType);
    if (agentOverrides.split(",").map((role) => role.trim()).includes(bare)) {
      return {
        decision: "deny",
        reason: withHookMarker("AGENT_OVERRIDE_NAMESPACED_DISPATCH",
          `AGENT_OVERRIDE_NAMESPACED_DISPATCH: \`dev-loops-run cli/index.mjs loop claude-launch\` rendered \`${bare.replace(/\s+/g, " ")}\` with extraTools for this session. ` +
          `Dispatch the bare agent type \`${bare.replace(/\s+/g, " ")}\` instead of ${JSON.stringify(targetAgentType)}.`),
      };
    }
  }
  const caller = normalizeAgentType(callerAgentType);
  const target = normalizeAgentType(targetAgentType);
  const gateChild = GATE_ROUND_CHILD_ROLES.has(target);
  const pullsGateUnit = typeof prompt === "string" && /pull-work-order/.test(prompt) && GATE_UNIT_TOKEN_RE.test(prompt);
  // The main session reads no execution index and has no standalone-judge exemption (ADR 3876).
  const mainSession = !callerAgentType && gateChild && pullsGateUnit;
  if (mainSession) {
    return {
      decision: "deny",
      reason: withHookMarker("GATE_COORDINATOR_REQUIRED",
        `GATE_COORDINATOR_REQUIRED: GATE-EXEC-GATE-COORDINATOR denied this \`${target}\` dispatch from the main session: its prompt pulls a gate work order. ` +
        "Run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n> --review` (plus `--auto` when the operator gave it) and dispatch its printed `dispatchPayload` to the `dev-loop` coordinator unchanged; " +
        "from that context the coordinator runs `loop startup --pr <n> --review` and the review round and, on an interactive run, hands back the review URL, the opener path and the submit command. " +
        "A prose brief that only quotes a work-order ref or execution identity is denied too: pass the text by file path or remove the token.",
        MAIN_SESSION_REVIEW_FORM),
    };
  }
  if (caller === DEV_LOOP_AGENT_TYPE && gateChild &&
    ((target === "judge" && !isStandaloneReviewJudgePointer(prompt, judgeWorkOrderRef)) || (pullsGateUnit && target !== "judge"))) {
    return {
      decision: "deny",
      reason: withHookMarker("GATE_COORDINATOR_REQUIRED",
        `GATE_COORDINATOR_REQUIRED: GATE-EXEC-GATE-COORDINATOR denied this \`${target}\` dispatch from the dev-loop coordinator. ` +
        "Run `dev-loops-run --repo-root <worktree> scripts/loop/emit-gate-coordinator-work-order.mjs --repo <owner/name> --pr <n> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> --harness <claude|pi|codex>` and dispatch its printed `dispatchPayload` to the `gate-coordinator` agent unchanged; it dispatches the round's review and judge agents and returns the typed round result." +
        dispatchDiagnostic(prompt, target, judgeWorkOrderRef)),
    };
  }
  // A fixer without an emitted pointer has no execution identity, so FIXER_NO_GRANT blocks its every write; deny at dispatch time instead.
  if (!callerAgentType && isWorkerAgentType(targetAgentType) && target === FIXER_AGENT_TYPE && !isDispatchPointer(prompt, "fixer")) {
    return {
      decision: "deny",
      reason: withHookMarker("MAIN_AGENT_FIXER_VIA_COORDINATOR",
        "MAIN_AGENT_FIXER_VIA_COORDINATOR: the main-agent contract boundary table allows a `fixer` dispatch only from within `dev-loop`. " +
        "This main-session dispatch carries no emitted fixer dispatch pointer, so the fixer has no execution identity and every write it makes is denied. " +
        `To address the findings, ${MAIN_SESSION_FIXER_FORM}.` + dispatchDiagnostic(prompt, "fixer", judgeWorkOrderRef),
        MAIN_SESSION_FIXER_FORM),
    };
  }
  const workerRole = caller === GATE_COORDINATOR_AGENT_TYPE ? null : workerContextRole(targetAgentType);
  const pointerRole = workerRole ?? (
    caller !== GATE_COORDINATOR_AGENT_TYPE && ["refiner", "dev-loops:refiner"].includes(targetAgentType) ? "refiner"
      : caller !== GATE_COORDINATOR_AGENT_TYPE && target === GATE_COORDINATOR_AGENT_TYPE ? "gate-coordinator"
      : !callerAgentType && target === DEV_LOOP_AGENT_TYPE ? "coordinator"
      : caller === DEV_LOOP_AGENT_TYPE && target === FIXER_AGENT_TYPE ? "fixer" : null);
  if (pointerRole && !isDispatchPointer(prompt, pointerRole)) {
    const emitter = pointerRole === "coordinator"
      ? "`dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> (--issue <n> [--lightweight | --ux-refine] | --pr <n> [--review | --ui-review] | --spike <path> | --plan-file <path> | --lightweight --lightweight-text <text>) [--auto]` for a fresh entry (the route flags are typed fields of its context), or `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry queue|direct --input <startup-output path> --harness <claude|pi|codex>` for a resumed one"
      : pointerRole === FIXER_AGENT_TYPE
        ? "`dev-loops-run scripts/loop/emit-fixer-work-order.mjs` with `--act-list-file <path> --gate <gate>`, `--threads-file <path>`, `--review-id <review node id>` or `--ci-file <path>`"
        : pointerRole === GATE_COORDINATOR_AGENT_TYPE
          ? "`dev-loops-run --repo-root <worktree> scripts/loop/emit-gate-coordinator-work-order.mjs --harness claude --repo <owner/name> --pr <n> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> [--operator-focus-file <path>]`"
          : `\`dev-loops-run scripts/loop/emit-worker-work-order.mjs --role ${pointerRole} --harness claude --repo <owner/name> (--issue <n> | --pr <n> | --plan-file <path>)\``;
    return {
      decision: "deny",
      reason: withHookMarker("GATE_DISPATCH_NOT_VERBATIM",
        `GATE_DISPATCH_NOT_VERBATIM: ADR 2482 denied this \`${target}\` dispatch: the prompt is not an emitted \`${pointerRole}\` dispatch pointer. ` +
        `Run ${emitter}, then dispatch its printed dispatch pointer byte for byte (surrounding whitespace is ignored), with no added prose.` + dispatchDiagnostic(prompt, pointerRole, judgeWorkOrderRef)),
    };
  }
  if (caller !== GATE_COORDINATOR_AGENT_TYPE) return ALLOW;
  if (!gateChild) {
    return {
      decision: "deny",
      reason: withHookMarker("GATE_COORDINATOR_DISPATCH_SCOPE",
        `GATE_COORDINATOR_DISPATCH_SCOPE: GATE-EXEC-GATE-COORDINATOR denied this ${JSON.stringify(targetAgentType ?? null)} dispatch from the gate coordinator. ` +
        "The gate coordinator dispatches only the round's `review` and `judge` agents; the dev-loop coordinator dispatches fixers and repeat rounds."),
    };
  }
  if (isDispatchPointer(prompt, target)) return ALLOW;
  return {
    decision: "deny",
    reason: withHookMarker("GATE_DISPATCH_NOT_VERBATIM",
      `GATE_DISPATCH_NOT_VERBATIM: GATE-EXEC-GATE-COORDINATOR denied this \`${target}\` dispatch: the prompt is not an emitted \`${target}:\` dispatchPrompt. ` +
      "Relay the emitter's dispatchPrompt byte for byte (surrounding whitespace is ignored), with no added prose, no `cd` wrapper and no extra flags. A same-head retry recovers through GATE-EXEC-ROUND-RETIREMENT and a fresh round." + dispatchDiagnostic(prompt, target, judgeWorkOrderRef)),
  };
}
