// GENERATED from packages/core/src/loop/bash-gate-decisions.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.
/**
 * Harness-neutral Bash-gate deny decisions, moved VERBATIM out of the Claude Code PreToolUse seam
 * (`packages/core/src/claude/hook-decisions.mjs`, `decideBashGate`), which now delegates to
 * `decideBashGateDeny`: same evaluation order, predicates and reason texts. The rules key on the
 * command string plus injected facts, never on Claude machinery, so a second adapter can reach these
 * same bodies instead of growing a drifting copy. The two rules that DO key on Claude role machinery
 * — the judge command restriction and the fixer pull-line / grant binding — stay at that edge. The
 * fact list and rule inventory are owned by `skills/docs/cross-harness-regression-contract.md`.
 *
 * Facts are injected per call, so this module stays pure. Every fact is REQUIRED, and an omitted or
 * mistyped one is refused fail-closed instead of defaulted: a permissive default silently switches
 * off the deny it backs (`humanMergeOnly: false` fails STOP-HUMAN-MERGE-001 open) and the omission is
 * invisible at the call site. `readyGate` is nullable as its own meaningful "not probed" value, which
 * still gates `gh pr ready`; any other value must be a well-formed probe.
 *
 * `BASH_GATE_RULES` is the ordered registry of registered rule IDs, whose ids and reason literals are
 * pinned by `packages/core/test/bash-gate-decisions.test.mjs`. Inline denies instead carry
 * `ruleId: null`. When a `gh pr ready` / `gh pr merge` command names no PR number, no rule more
 * specific than the triggering verb is attributable, so that site borrows the verb's registry id.
 *
 * Pure and side-effect free.
 */

import {
  deriveInManagedRepo,
  commandContainsGhPrReady,
  commandContainsGhPrMerge,
  commandContainsGhPrCreate,
  extractPrNumberFromGhPrReadyAnywhere,
  extractPrNumberFromGhPrMergeAnywhere,
  extractRepoFlagsFromGhPrCreateSegments,
  extractRepoFlagsFromGhPrMergeSegments,
  extractRepoFlagsFromGhPrReadySegments,
  commandContainsRawExternalWrite,
  extractRepoFlagsFromExternalWriteSegments,
  commandContainsGitStash,
  commandContainsGuardedGitPush,
  commandContainsGuardBypassGitPush,
  commandContainsGhApiMerge,
  commandContainsGhSubcmdVerb,
  commandContainsSubIssueAdHocBypass,
  commandContainsReplyResolveBypass,
  commandContainsGraphqlResolveReviewThread,
  commandContainsCopilotRequestBypass,
  commandContainsCopilotSummonComment,
  commandContainsRawPrBodyEdit,
  commandContainsRawPrBodyApiWrite,
  commandContainsDetachedWaitTool,
  commandContainsTimeoutWrappedSanctionedTool,
  waitUntilProbeCommands,
  classifyDecisionRecorderCommand,
  commandContainsInlineInterpreter,
  inlineInterpreterDenyDetail,
  commandContainsCodeVerificationEntrypoint,
  commandNamesMergeScript,
  shellSegments,
} from "./_bash-command-classify.mjs";

/**
 * The agent type (Claude `agent_type` / the canonical agent name) that owns repo mutations.
 * Only this subagent — not arbitrary subagents (Explore, Plan, generic Task agents) — may
 * bypass the main-agent read-only boundary.
 */
export const DEV_LOOP_AGENT_TYPE = "dev-loop";

/** The gate-round capsule agent (GATE-EXEC-GATE-COORDINATOR, ADR 0112). */
export const GATE_COORDINATOR_AGENT_TYPE = "gate-coordinator";
/**
 * Callers that hold the coordinator write and verify boundaries: the gate coordinator never loosens
 * them. Kept module-private and asked through `isCoordinatorRole` below — an exported Set is a mutable
 * boundary container, so a consumer's `.add(...)` would widen the coordinator boundary for the rest of
 * a long-lived hook/extension process.
 */
const COORDINATOR_AGENT_TYPES = new Set([DEV_LOOP_AGENT_TYPE, GATE_COORDINATOR_AGENT_TYPE]);

/**
 * True when the calling agent holds the coordinator write/verify boundaries. The one accessor the
 * shared rules and the Claude seam both call, so the Set above cannot be widened by mutation.
 * @param {string|null|undefined} role @returns {boolean}
 */
export const isCoordinatorRole = (role) => COORDINATOR_AGENT_TYPES.has(normalizeAgentType(role));

/**
 * Normalize a harness agent value that may be PLUGIN-NAMESPACED
 * (`<plugin-name>:<agent-name>`, e.g. `dev-loops:dev-loop`) to the bare agent name the coordinator
 * deciders compare against `DEV_LOOP_AGENT_TYPE`. Returns the substring after the last `:` when
 * present, else `agentType` unchanged (including `null`/non-string, passed through as-is).
 *
 * Applied in the coordinator-scoped deciders (`decideBashGate`, `decideBashGateDeny`,
 * `decideCoordinatorWriteGuard`). Deliberately NOT applied in `decideWriteGuard` — its
 * main-agent allow-set boundary is covered by the `DEVLOOPS_RUN_ID` run-id check first, and
 * broadening that decider's comparison is out of scope for the coordinator→worker delegation
 * boundary.
 * @param {string|null|undefined} agentType @returns {string|null|undefined}
 */
export function normalizeAgentType(agentType) {
  if (typeof agentType !== "string") return agentType;
  const idx = agentType.lastIndexOf(":");
  return idx === -1 ? agentType : agentType.slice(idx + 1);
}

// Intermediate tokens exclude shell separators so a compound command that only names the file is not an invocation.
// The interpreter may carry a path prefix and follow a backtick; the script path itself also matches as a command head.
// `optionalExt` also matches the extensionless run form (`bun scripts/github/<stem>`); a `.test.mjs` path or a name with a suffix after the stem still fails the end lookahead.
const scriptInvocationRe = (stem, optionalExt = false) => new RegExp(String.raw`(?:(?:^|[\s;&|(\`])(?:[^\s;&|()\`]*\/)?(?:node\s+(?:(?!(?:--check|-c)\s)[^\s;&|()\`]+\s+)*?|(?:dev-loops-run|bun)\s+(?:[^\s;&|()\`]+\s+)*?)|(?:^|[\n;&|(\`])\s*)[^\s;&|()\`]*${stem}${optionalExt ? String.raw`(?:\.mjs)?` : String.raw`\.mjs`}(?=$|[\s;&|)\`<>"'}])`);
const UNRESOLVE_INVOCATION = scriptInvocationRe("unresolve-review-thread");
/** True when the command runs scripts/github/unresolve-review-thread.mjs (issue 2577). */
export const isUnresolveInvocation = (command) => typeof command === "string" && UNRESOLVE_INVOCATION.test(command);

/**
 * Whether the command string also invokes an evidence-writing script (findings-log ledger or
 * checkpoint-verdict upsert). Used only to enrich the merge-block message — a compound
 * command combining an evidence write with `gh pr merge` is blocked pre-execution, so the write
 * never runs; this substring check has no false-negative cost (worst case: the plain message).
 */
function commandContainsEvidenceWrite(command) {
  return command.includes("write-gate-findings-log") || command.includes("upsert-checkpoint-verdict");
}

/**
 * The Bash-gate deny rules that carry a registered rule ID (a `skills/docs/required-rules.json`
 * entry defined in an owning contract doc), in EVALUATION ORDER. `decideBashGateDeny` returns the
 * matching id with its deny, so the list travels with the decisions instead of living only in a test
 * fixture — and `packages/core/test/bash-gate-decisions.test.mjs` asserts this exact list and each
 * rule's exact reason literal, so a reordered or reworded rule fails.
 *
 * Three denies below are inline denials with no registered rule ID — the unresolve owner allowlist,
 * the subagent ad-hoc external-write deny and the subagent merge-pr deny — so they
 * return `ruleId: null` and stay out of this list: listing them would mint rule IDs the rule registry
 * does not own.
 */
export const BASH_GATE_RULES = Object.freeze([
  "COORDINATOR-VERIFY-BOUNDARY",
  "OPS-NO-INLINE-INTERPRETER",
  "COPILOT-FOLLOWUP-WAIT-TOOLS",
  "OPS-NO-TIMEOUT-WRAPPER",
  "OPERATOR-DECISION-RECORDER",
  "SUBISSUE-NO-ADHOC-BYPASS",
  "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
  "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
  "ADR-TRIPWIRE-STANDING-WAIVER",
  "WORKTREE-NO-STASH",
  "WORKTREE-SUBAGENT-PUSH-GUARD",
  "MAIN-AGENT-ORCHESTRATOR-PUSH",
  "RAW-GH-WRAPPER-ONLY",
  "STOP-HUMAN-MERGE-001",
  "OPS-DRAFT-FIRST-PR",
  "RAW-GH-PR-MERGE-BYPASS",
  "GATE-COMMENT-DRAFT-REQUIREMENTS",
  "OPS-EDITOR-TOOL-WRITES",
]);

/**
 * The raw `gh <subcmd> <verb>` forms that have a sanctioned wrapper, one row each. `RAW-GH-WRAPPER-ONLY`
 * denies each row's form, and its optional gh `aliases` verbs, and names `wrapper` plus `flags` as the compliant form; a new wrapper is one row.
 * A row with `subagentOnly: true` is denied only for a subagent (role non-null); the main agent keeps the raw form.
 * `scripts/loop/sanctioned-commands.mjs` exposes the same rows as `SANCTIONED_COMMANDS.rawGh`.
 */
export const RAW_GH_WRAPPERS = Object.freeze([
  { subcmd: "issue", verb: "create", aliases: ["new"], wrapper: "scripts/github/create-issue.mjs", flags: "" },
  { subcmd: "issue", verb: "edit", wrapper: "scripts/github/edit-issue.mjs", flags: "--body-file" },
  { subcmd: "issue", verb: "close", wrapper: "scripts/github/edit-issue.mjs", flags: "--state closed --reason completed" },
  { subcmd: "issue", verb: "reopen", wrapper: "scripts/github/edit-issue.mjs", flags: "--state open" },
  { subcmd: "label", verb: "create", wrapper: "scripts/github/create-label.mjs", flags: "--name" },
  { subcmd: "run", verb: "rerun", subagentOnly: true, wrapper: "scripts/github/rerun-failed-ci.mjs", flags: "--pr <n> --head-sha <sha> --job <failed job> --reason <text>" },
].map((row) => Object.freeze(row)));

/**
 * The deny rules whose compliant form the denied actor may run itself (OPS-POLICY-HOOK-DENIAL-RECOVERABLE).
 * A deny for a key here ends with the marker line `policy-hook: <rule-id>; compliant form: <text>`.
 * The dev-loops denies that stop the actor live in `TERMINAL_STOP_REASONS`; `withHookMarker` builds both marker lines.
 */
export const POLICY_HOOK_COMPLIANT_FORMS = Object.freeze({
  "OPS-NO-INLINE-INTERPRETER": "rerun the command without the inline interpreter; parse with --jq/--silent and write files with the editor tools",
  "COPILOT-FOLLOWUP-WAIT-TOOLS": "run a bounded foreground probe with an explicit --timeout <seconds>, or for a local condition run `dev-loops-run --repo-root <checkout> cli/index.mjs loop wait-until --timeout <seconds> -- <probe command>`",
  "OPS-NO-TIMEOUT-WRAPPER": "run the command bare, without the `timeout N` prefix",
  "OPERATOR-DECISION-RECORDER": "the main agent runs `dev-loops-run cli/index.mjs decision record ...`; a subagent returns the decision in its hand-back",
  "SUBISSUE-NO-ADHOC-BYPASS": "use the sanctioned manage-sub-issues wrapper",
  "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER": "use scripts/github/reply-resolve-review-thread.mjs or reply-resolve-review-threads.mjs",
  "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY": "use scripts/github/request-copilot-review.mjs for Copilot; for a human reviewer the orchestrator runs `dev-loops-run cli/index.mjs gate offer-human-handoff --request-review <login> --repo <owner/name> --pr <n>` after operator confirmation, and a subagent hands back the login",
  "ADR-TRIPWIRE-STANDING-WAIVER": "write the body through `dev-loops-run cli/index.mjs pr edit` or `issue edit`, and run any read as a separate call",
  "WORKTREE-NO-STASH": "use `git diff`, a patch file or a scratch worktree",
  "RAW-GH-WRAPPER-ONLY": "run the matching wrapper through `dev-loops-run`, as the denial names it",
  "OPS-DRAFT-FIRST-PR": "open the PR with `dev-loops-run cli/index.mjs pr create`",
  "OPERATOR-OWNED-LINE": "write the comment through scripts/github/comment-issue.mjs or edit-comment.mjs with --body-file, and run any read as a separate call",
  "COORDINATOR-VERIFY-BOUNDARY": "delegate the check to a quality worker; a gate coordinator runs `gate resolve-validation` or returns a typed observation",
  "OPS-EDITOR-TOOL-WRITES": "write the file with the Edit or Write tool",
  "COORDINATOR_DELEGATION_BOUNDARY": "delegate the edit to a developer worker; a gate coordinator writes only round artifacts under `tmp/` and returns a typed observation",
  "GATE_COORDINATOR_REQUIRED": "run `dev-loops-run --repo-root <worktree> scripts/loop/emit-gate-coordinator-work-order.mjs` for the round and dispatch its printed `dispatchPayload` to the `gate-coordinator` agent unchanged",
  "JUDGE_READ_BOUNDARY": "read with `Read` or a listed read-only search form",
  "FIXER_PULL_LINE": "run the dispatched pull line again, alone",
  "JUDGE_WRITE_BOUNDARY": "write only a verdict file at the pulled outputRef",
  "WORKTREE-WRONG-CHECKOUT-GUARD": "edit the worktree copy",
  "FIXER_NO_GRANT": "run the exact dispatched pull line alone, then the template pull line if its printed work order names one, then write",
  "WORKER_PULL_LINE": "run the printed pull line alone",
  "WORKER_NO_GRANT": "run the dispatched context pull for the target branch, then its bound template pull before writing",
  "AGENT_OVERRIDE_NAMESPACED_DISPATCH": "dispatch the bare agent type",
  "GATE_COORDINATOR_DISPATCH_SCOPE": "return the typed round result to the dev-loop coordinator",
  "GATE_DISPATCH_NOT_VERBATIM": "relay the emitted dispatchPrompt byte for byte",
  "MAIN_AGENT_FIXER_VIA_COORDINATOR": "run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --pr <n>` and dispatch its printed `dispatchPayload` unchanged to the `dev-loop` coordinator, which emits the fixer work order",
  "MERGE_ASK_APPROVAL_NAME_HIT": "read the file with the Read tool, or drop the file name from the command",
  "LOCAL-COMMIT-BEFORE-EXIT": "commit the dirty paths, then stop",
  MERGE_PR_OWNER: "read merge-pr.mjs with the Read tool; only the main session runs it",
});

/**
 * The dev-loops denies that stop the actor (OPS-HOOK-STOP-CLASS): deny id to `{ class, reason }`.
 * `escalate`: the agent may not decide this, so an operator or the orchestrator must.
 * `process-change`: the outcome shows that a rule, contract or tool must change.
 * The key set is disjoint from `POLICY_HOOK_COMPLIANT_FORMS`.
 */
export const TERMINAL_STOP_REASONS = Object.freeze({
  UNRESOLVE_OWNER: { class: "escalate", reason: "authority: only the orchestrator or the dev-loop coordinator unresolves a review thread." },
  "STOP-HUMAN-MERGE-001": { class: "escalate", reason: "authority: a human merges this repo's pull requests." },
  "RAW-GH-PR-MERGE-BYPASS": { class: "escalate", reason: "authority: a merge runs only through the orchestrator's merge-pr wrapper." },
  "WORKTREE-SUBAGENT-PUSH-GUARD": { class: "escalate", reason: "authority: a history rewrite, a remote ref deletion, a hook bypass or a default-branch override on push is the orchestrator's." },
  "MAIN-AGENT-ORCHESTRATOR-PUSH": { class: "escalate", reason: "authority: a main agent push never bypasses the default-branch guard, so only the lane-branch lease push and the release tag forms run." },
  "GATE-COMMENT-DRAFT-REQUIREMENTS": { class: "escalate", reason: "gate order: the draft_gate evidence must exist before the PR leaves draft." },
  SUBAGENT_EXTERNAL_WRITE: { class: "escalate", reason: "authority: a subagent writes to GitHub only through the sanctioned wrappers, and anything else, such as issue creation, the orchestrator performs." },
  MAIN_AGENT_READONLY_BOUNDARY: { class: "escalate", reason: "authority: the main agent mutates no repository file, so the dev-loop subagent does." },
  FIXER_MUTATION_BOUNDARY: { class: "escalate", reason: "authority: a fixer mutates only inside its work order's grant." },
  "MERGE-ASK-APPROVAL": { class: "escalate", reason: "authority: only the operator answers the approval question." },
  HOOK_GUARD_FAILED: { class: "process-change", reason: "the hook failed or lacked a fact, so the hook or its caller needs a fix." },
});

/**
 * Append the one marker line for `denyId` to a deny reason: `policy-hook: <id>; compliant form: <text>`
 * or `stop: <class>; <id>; <reason>`, from whichever map holds the id. The only code that builds either line.
 * Lookup order: `POLICY_HOOK_COMPLIANT_FORMS` (read by Claude Code hooks), then `harnessForms` (a harness-owned
 * map that no Claude Code hook reads, such as `PI_POLICY_HOOK_COMPLIANT_FORMS` in `extension/readonly-role-gate.ts`),
 * then `TERMINAL_STOP_REASONS`. Claude Code callers pass no `harnessForms`.
 */
export function withHookMarker(denyId, reason, form = null, harnessForms = null) {
  if (denyId == null) return reason;
  if (Object.hasOwn(POLICY_HOOK_COMPLIANT_FORMS, denyId)) return `${reason}\npolicy-hook: ${denyId}; compliant form: ${form ?? POLICY_HOOK_COMPLIANT_FORMS[denyId]}`;
  if (harnessForms && Object.hasOwn(harnessForms, denyId)) return `${reason}\npolicy-hook: ${denyId}; compliant form: ${form ?? harnessForms[denyId]}`;
  if (Object.hasOwn(TERMINAL_STOP_REASONS, denyId)) return `${reason}\nstop: ${TERMINAL_STOP_REASONS[denyId].class}; ${denyId}; ${TERMINAL_STOP_REASONS[denyId].reason}`;
  throw new Error(`withHookMarker: unregistered deny id ${denyId}; register it in POLICY_HOOK_COMPLIANT_FORMS or TERMINAL_STOP_REASONS (packages/core/src/loop/bash-gate-decisions.mjs) or in the harness map passed as harnessForms`);
}

/**
 * The adapter-supplied facts this decision reads, each with the shape it must have. A missing or
 * mistyped entry refuses the decision instead of defaulting: `humanMergeOnly = false` would fail
 * STOP-HUMAN-MERGE-001 open, `inManagedContext = false` would switch every managed-repo rule off,
 * and a silent default made exactly that omission invisible at the call site. `command` is checked
 * here too — it is the fact every rule reads, so a caller that omits it or spells it `cmd` would
 * otherwise run all of them against an `undefined` command and allow. A slug is nullable (an
 * unresolvable identity still gates, fail closed). `readyGate` is checked here too, with a validator
 * that keeps its meaningful "not probed" value (`null`, or an absent key) while refusing a malformed
 * non-null bag: without it `{ ok: true }` or `{ passed: "true" }` would silently degrade to "not
 * probed", and the deny would then misreport the block as missing evidence instead of naming the bad
 * fact.
 */
const ADAPTER_FACTS = Object.freeze([
  ["command", (value) => typeof value === "string"],
  ["role", (value) => value === null || typeof value === "string"],
  ["repoSlug", (value) => value === null || typeof value === "string"],
  ["managedRepoSlug", (value) => value === null || typeof value === "string"],
  ["inManagedContext", (value) => typeof value === "boolean"],
  ["humanMergeOnly", (value) => typeof value === "boolean"],
  ["enforceCoordinator", (value) => typeof value === "boolean"],
  // `null`/absent is the meaningful "not probed" value; any other value must be a real probe of the
  // documented `{ passed: boolean, error: string|null }` shape, so a malformed bag is refused instead
  // of being read as "not probed". A non-null `error` must be a NON-EMPTY string: both deny sites read
  // `gateError` for truthiness, so an empty string would be read as "not probed" again and the deny
  // would misreport the block as missing evidence.
  ["readyGate", (value) =>
    value === null || value === undefined
    || (typeof value === "object" && typeof value.passed === "boolean"
      && (value.error === null || (typeof value.error === "string" && value.error.length > 0)))],
]);

/**
 * The unresolve owner allowlist (issue 2577) as its own rule: reopening a resolved review thread is
 * owned by the main agent (no role) and the dev-loop coordinator, so any other subagent context is
 * denied the script. The discriminator is the ROLE name alone, which every role-resolving adapter
 * supplies, so this is a harness-neutral rule and not a Claude-only one.
 *
 * Exported because `decideBashGateDeny` runs it FIRST among its rules while a caller that keeps its
 * own role branches ahead of the shared set — the Claude seam, whose judge boundary precedes the
 * shared deny — must reach the SAME body at that earlier point instead of keeping a second copy.
 * @param {Object} params
 * @param {string} params.command - The Bash command string.
 * @param {string|null|undefined} params.role - Calling agent; null is the main agent / operator.
 * @returns {{ruleId: string|null, reason: string}|null} The deny decision, or null when allowed.
 */
export function decideUnresolveOwnerDeny({ command, role }) {
  const actor = normalizeAgentType(role);
  if (actor != null && actor !== DEV_LOOP_AGENT_TYPE && isUnresolveInvocation(command)) {
    // Inline deny with no registered rule ID (see BASH_GATE_RULES).
    // ponytail: token match only. Quote splitting, globs or variable expansion bypass it; this is a guardrail for cooperative agents.
    return {
      ruleId: null,
      reason: withHookMarker("UNRESOLVE_OWNER",
        `The ${String(actor).replace(/\s+/g, " ")} agent may not unresolve review threads: scripts/github/unresolve-review-thread.mjs ` +
        "is owned by the orchestrator (main agent) and the dev-loop coordinator. Report the wrongly resolved thread in your hand-back and let the owner run it."),
    };
  }
  return null;
}

/**
 * Merge ownership (issue 2500, `docs/decisions/3744-merge-owner-literal-allowlist-and-redirect-tokens.md`): `merge-pr.mjs` is orchestrator-owned, so any subagent role is denied a Bash command whose text names it, `--check`, shell reads and heredocs included.
 * The match is the plain name check `commandNamesMergeScript`, with or without the `.mjs` extension, after each backslash-newline is deleted and quotes, backslashes and a `$` before a quote are removed (`merge-""pr`, `merge\-pr`). It denies when either view matches: the plain text, or the text with each `$'...'` span decoded first (`merge$'\x2d'pr`). It parses no shell grammar and has no exemption.
 * A `merge-pr` test-file path (`test/github/merge-pr.test.mjs`) is allowed (ADR 0297). The compliant form is the Read tool.
 * The top-level session (role null) keeps every form. Keys on the role name alone, like the unresolve allowlist.
 * ponytail: ceiling: a name assembled at run time by a variable, a command substitution, a glob or a brace expansion (`m=merge; ...$m-pr`, `merge-pr.m*`, `merge-pr.{mjs,}`) is not caught; the orchestrator is the only actor allowed to run the script.
 * @param {{command: string, role: string|null|undefined}} params
 * @returns {{ruleId: null, reason: string}|null}
 */
export function decideMergePrOwnerDeny({ command, role }) {
  if (typeof role !== "string" || typeof command !== "string" || !commandNamesMergeScript(command)) return null;
  return {
    ruleId: null,
    reason: withHookMarker("MERGE_PR_OWNER",
      `The ${normalizeAgentType(role).replace(/\s+/g, " ")} agent may not run merge-pr: scripts/github/merge-pr.mjs, \`--check\` included, is owned by the orchestrator (main agent). ` +
      "Hand back the merge-ready evidence instead; the orchestrator runs `merge-pr.mjs --check` and the merge."),
  };
}

/**
 * Decide whether a Bash command must be denied by a dev-loop gate boundary.
 *
 * Gated commands on the managed repo (each rationale sits inline at its check):
 *   - `gh pr create` — blocked outright; PR creation must flow through the canonical wrapper
 *     (`scripts/github/create-pr.mjs` / `dev-loops-run cli/index.mjs pr create`), which always drafts and self-assigns.
 *   - `gh pr ready` — blocked without clean draft_gate evidence for the command's PR.
 *   - `gh pr merge` — blocked outright, and blocked earlier still under `humanMergeOnly`
 *     (STOP-HUMAN-MERGE-001). The sanctioned path is `scripts/github/merge-pr.mjs`; its gate
 *     evidence check requires a clean draft_gate transition record + current-head pre_approval_gate
 *     (GATE-COMMENT-DRAFT-REQUIREMENTS in skills/docs/gate-review-comment-contract.md).
 *   - raw `gh issue comment` / `gh pr comment` — blocked ONLY from a SUBAGENT context
 *     (`role` non-null) on the managed repo. Sanctioned external writes flow through node
 *     wrappers; the MAIN AGENT / operator (role null) retains direct access to these two.
 *   - RAW-GH-WRAPPER-ONLY — the raw `gh` forms of the RAW_GH_WRAPPERS rows (including
 *     `gh issue edit`) are blocked for EVERY actor in a managed context. A subagent's raw `gh issue create`
 *     is checked first by the subagent external-write deny and keeps its terminal stop for every `--repo`; role null gets the marker.
 *     A `subagentOnly` row (`gh run rerun`) is denied only for a subagent. A raw `gh issue view`, `gh issue list` or `gh pr view` passes unless it prints
 *     comment or review text (`--comments` or `-c` on a view verb, or a `--json` list with `comments`, `reviews` or `latestReviews`).
 *   - the actor-independent guard rules (inline interpreters, detached wait tools, `timeout`-wrapped
 *     sanctioned tools, ad-hoc sub-issue / thread-reply / Copilot-request writes, raw PR/issue body
 *     writes, `git stash`), the coordinator verify boundary, and the unresolve owner allowlist.
 *
 * @param {Object} params
 * @param {string} params.command - The Bash command string.
 * @param {string|null} params.role - Calling agent (the Claude `agent_type`, and the Pi
 *   `active_agent` role once the Pi adapter injects it); null for the main agent / operator, any
 *   other string for a subagent context.
 * @param {string|null} params.repoSlug - Resolved owner/name of the cwd repo (null if unknown).
 * @param {string|null} params.managedRepoSlug - Resolved owner/name of the dev-loops-managed
 *   repo (the repo `inManagedContext` refers to), or null when the identity can't be resolved.
 * @param {boolean} params.inManagedContext - Whether the current repo is dev-loops-managed (a
 *   `.devloops` config exists at its root).
 * @param {boolean} params.humanMergeOnly - Effective repo `autonomy.humanMergeOnly` invariant;
 *   when true, `gh pr merge` is refused actor-independently (STOP-HUMAN-MERGE-001).
 * @param {boolean} params.enforceCoordinator - Strict mode for the COORDINATOR-VERIFY-BOUNDARY
 *   boundary (`DEVLOOPS_COORDINATOR_READONLY=1`). Default fail-open.
 * @param {{passed: boolean, error: string|null}|null} [params.readyGate] - Draft-gate evidence
 *   probe result for the command's PR; null when the adapter did not probe.
 * @returns {{ruleId: string|null, reason: string}|null} The deny decision, or null to allow.
 *   `ruleId` is null for the three inline denies that carry no registered rule ID and for the
 *   missing-facts deny. A deny with a rule ID gets its marker line from `withHookMarker` as the last
 *   line of the reason; the null-ID denies mark themselves with their own deny id.
 */
export function decideBashGateDeny(facts = {}) {
  const deny = decideBashGateDenyUnmarked(facts) ?? decideShellWriteDeny(facts ?? {});
  if (!deny) return deny;
  const { form, ...decision } = deny;
  return { ...decision, reason: withHookMarker(deny.ruleId, deny.reason, form) };
}

/**
 * The raw `gh issue view|list|ls` or `gh pr view` segment of `command` that prints comment or review text: `--comments`/`-c` (view verbs), or a
 * `--json` field list holding `comments`, `reviews` or `latestReviews`. Comment and review text is untrusted, so the check routes
 * the read to a wrapper script (a wrapper trust filter is a follow-up candidate). Returns the wrapper row's compliant form, or null.
 * ponytail: token match per segment. A flag fused into a short-flag cluster (`-cR`) or a gh alias slips through; this is a guardrail for cooperative agents.
 */
const RAW_GH_READ_VERBS = [
  ["issue", "view", "view-issue"], ["issue", "list", "view-issue"], ["issue", "ls", "view-issue"], ["pr", "view", "view-pr"],
];

function rawGhCommentReadForm(command) {
  for (const segment of shellSegments(command)) {
    const row = RAW_GH_READ_VERBS.find(([subcmd, name]) => commandContainsGhSubcmdVerb(segment, subcmd, name));
    if (!row) continue;
    const [, verb, wrapper] = row;
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
    const fields = words.flatMap((word, i) => (word === "--json" ? [words[i + 1] ?? ""] : word.startsWith("--json=") ? [word.slice(7)] : []));
    // `-c` means `--comments` on a view verb only; `gh issue list` has no such short flag.
    if ((verb === "view" && words.some((word) => /^(?:--comments|-c)(?:=|$)/.test(word))) || fields.some((list) => list.split(",").some((field) => /^(?:comments|reviews|latestReviews)$/i.test(field.replace(/^["']|["']$/g, ""))))) {
      return `dev-loops-run scripts/github/${wrapper}.mjs --json ${wrapper === "view-issue" ? "comments" : "<fields>"}`;
    }
  }
  return null;
}

/** A developer or fixer by bare name or the `dev-loops:` namespace only; `otherplugin:developer` is a namesake. */
const isShellWriteWorker = (role) => typeof role === "string" && /^(?:dev-loops:)?(?:developer|fixer)$/.test(role);
const SHELL_WRITE_VERB = { write: "writes", copy: "copies to", remove: "removes", run: "runs the script" };

/**
 * OPS-EDITOR-TOOL-WRITES (issue 2683), the last rule: a shell write by a coordinator (under `enforceCoordinator`) or a developer or fixer (always on).
 * The adapter supplies `shellWrites`, each target classified as `{ path, op, unresolvable, repoMutation, existingFile }` (absent means none, so an adapter without the fact, such as Pi, never denies).
 * A coordinator is denied a repo-mutating write or copy, the removal of an existing file and a script run under `tmp/`.
 * A worker is denied a repo-mutating write, a copy over an existing file (the hook resolves a directory destination to `<dir>/<basename>`) and a copy under a `.git` segment (`gitDir`); its rename to a new path and `rm` stay (WORKTREE-NONINTERACTIVE-FILE-OPS).
 * An unresolvable target is denied for either role, except a worker `rm`. A coordinator deny keeps the COORDINATOR_DELEGATION_BOUNDARY marker, so its `ruleId` is null.
 */
function decideShellWriteDeny({ role = null, enforceCoordinator = false, shellWrites = [] }) {
  const coordinator = enforceCoordinator === true && isCoordinatorRole(role);
  if (!coordinator && !isShellWriteWorker(role)) return null;
  const denies = (t) => {
    if (t.op === "run") return coordinator;
    if (t.op === "remove") return coordinator ? t.unresolvable || t.existingFile : false;
    return t.unresolvable || (coordinator || t.op === "write" ? t.repoMutation : t.existingFile || t.gitDir);
  };
  const target = Array.isArray(shellWrites) ? shellWrites.find(denies) : null;
  if (!target) return null;
  const what = `${SHELL_WRITE_VERB[target.op]} ${JSON.stringify(target.path)} from the shell`;
  const literal = target.unresolvable ? " The target cannot be resolved to a literal path, so rerun with a literal path: an absolute path, or a relative path after a `cd` joined to the write with `&&`." : "";
  return coordinator
    ? { ruleId: null, reason: withHookMarker("COORDINATOR_DELEGATION_BOUNDARY", `Coordinator write boundary: this command ${what}.${literal} Delegate this edit to a fresh developer worker instead of writing it directly. See skills/docs/main-agent-contract.md.`) }
    : { ruleId: "OPS-EDITOR-TOOL-WRITES", reason: `OPS-EDITOR-TOOL-WRITES denied: a developer or fixer writes repository files only with the Edit and Write tools, and this command ${what}.${literal} Write the file with the Edit or Write tool.` };
}

function decideBashGateDenyUnmarked(facts) {
  // A null BAG is coerced, never destructured directly: a throw does not block a PreToolUse command,
  // so throwing here would lose the very deny this validation exists to produce.
  const injected = facts ?? {};
  const missing = ADAPTER_FACTS.filter(([name, isValid]) => !isValid(injected[name])).map(([name]) => name);
  if (missing.length > 0) {
    return {
      ruleId: null,
      reason: withHookMarker("HOOK_GUARD_FAILED",
        `Bash gate blocked: the caller supplied no valid ${missing.join(", ")} fact(s), so the shared deny ` +
        "decision cannot run. Inject every adapter fact (`command`, `role`, `repoSlug`, `managedRepoSlug`, " +
        "`inManagedContext`, `humanMergeOnly`, `enforceCoordinator`, `readyGate`) instead of omitting one; " +
        "`readyGate` accepts only its 'not probed' shapes (`null` or an absent key) or a " +
        "`{ passed: boolean, error: string|null }` probe."),
    };
  }
  // Past the validation `command` is a required string, so the allow path for a non-string command is
  // gone: "nothing to gate" no longer means "run no rule", it means a missing fact.
  const { command, role, repoSlug, managedRepoSlug, inManagedContext, humanMergeOnly, enforceCoordinator, readyGate = null } = injected;
  const gatePassed = readyGate?.passed === true;
  // Collapse newlines so probe stderr cannot inject a marker-looking last line into a deny reason.
  const gateError = readyGate?.error?.replace(/\s+/g, " ") ?? null;

  // `loop wait-until` runs the argv after `--` itself, so no segment head names it: every deny applies to that probe as its own command.
  for (const probe of waitUntilProbeCommands(command)) {
    const denied = decideBashGateDenyUnmarked({ ...injected, command: probe });
    if (denied) return denied;
  }

  // Unresolve ownership (issue 2577) is the FIRST rule, so this shared set reproduces the Claude
  // seam's evaluation order exactly (there the owner allowlist is checked before the judge and fixer
  // boundaries, which is why a `judge` attempt on the script reports the owner-allowlist reason).
  const unresolve = decideUnresolveOwnerDeny({ command, role });
  if (unresolve) {
    return unresolve;
  }
  const mergeOwner = decideMergePrOwnerDeny({ command, role });
  if (mergeOwner) {
    return mergeOwner;
  }

  // COORDINATOR-VERIFY-BOUNDARY: a known code-verification/build entrypoint (bun run
  // verify/test, vitest, npm test/run test/run build, ...) run inline by the dev-loop COORDINATOR
  // itself (agent_type "dev-loop" or "gate-coordinator"). The hook allows WORKER subagents to run targeted checks;
  // full-repository runs still belong to gate resolve-validation. Only the coordinator is scoped
  // out here, mirroring `decideCoordinatorWriteGuard`'s
  // agent_type discriminator. Opt-in via the same `DEVLOOPS_COORDINATOR_READONLY=1` flag as the
  // write-guard boundary; default fail-open. Not scoped to `inManagedRepo` — this is a local
  // command-invocation boundary (which binary ran), not a GitHub-repo-targeting one.
  if (enforceCoordinator && isCoordinatorRole(role) && commandContainsCodeVerificationEntrypoint(command)) {
    // A gate coordinator dispatches no worker (decideAgentDispatch), so its reason names its own path.
    const reason = normalizeAgentType(role) === GATE_COORDINATOR_AGENT_TYPE
      ? "COORDINATOR-VERIFY-BOUNDARY: the gate coordinator must not run code-verification/build " +
        "commands inline. Run the round's full validation through `dev-loops-run cli/index.mjs gate resolve-validation`; " +
        "for any other check, stop and return a typed observation to the dev-loop coordinator " +
        "(GATE-EXEC-GATE-COORDINATOR). See skills/docs/main-agent-contract.md."
      : "COORDINATOR-VERIFY-BOUNDARY: the dev-loop coordinator must not run code-verification/build " +
        "commands inline. Delegate targeted checks to a fresh worker subagent (developer/fixer/" +
        "quality), which reports back a compact pass/fail plus any failing-test names. " +
        "Request local full-repository validation through `dev-loops-run cli/index.mjs gate resolve-validation` on a clean commit; when " +
        "checking a pushed commit, prefer CI's structured conclusion (`gh pr checks` / " +
        "scripts/github/detect-checkpoint-evidence.mjs) over a local run. See skills/docs/main-agent-contract.md.";
    return { ruleId: "COORDINATOR-VERIFY-BOUNDARY", reason };
  }
  // Normalize (trim + case-fold) so a divergent slug (surrounding whitespace, casing) does not
  // silently fail OPEN. A repo is dev-loops-managed when inManagedContext is true (a .devloops
  // config exists at its root); the managed slug is that repo's resolved identity, which may be
  // unresolvable (null). FAIL CLOSED: inside a managed context whose identity can't be resolved,
  // every guard below still applies (inManagedRepo stays true) rather than silently allowing
  // everything — an unresolvable identity must never disable the guard suite.
  const managedSlug = (managedRepoSlug ?? "").trim().toLowerCase() || null;
  const inManagedRepo = deriveInManagedRepo({ inManagedContext, managedRepoSlug, repoSlug });

  // OPS-NO-INLINE-INTERPRETER: inline interpreters (`node -e`/`--eval`/`-p`, `python3 -c`,
  // `bun -e`/`--eval`/`-p`/`--print`/`bun -`, heredocs fed to node/python/bun) are barred actor-independently on the target repo — the rule bars
  // "Coordinator and agent flows"; sanctioned output parsing uses `--jq`/`--silent`, never an
  // inline interpreter.
  if (inManagedRepo && commandContainsInlineInterpreter(command)) {
    return {
      ruleId: "OPS-NO-INLINE-INTERPRETER",
      reason:
        "OPS-NO-INLINE-INTERPRETER: inline interpreters (node -e/--eval/-p, python3 -c, bun -e/--eval/-p/--print, bun -, " +
        "heredoc to node/python/bun) are barred in the dev-loop flow. Parse tool output via --jq/--silent and mutate " +
        "files via the editor/patch tools or a --jq-composed --body-file, never an inline interpreter." +
        inlineInterpreterDenyDetail(command),
    };
  }

  // COPILOT-FOLLOWUP-WAIT-TOOLS: banned detached/polling wait wrappers. Actor-independent: the
  // coordinator/main agent — not subagents only — is the actor that leaves backgrounded
  // `until`/`while … sleep … done` poll loops and bare-`&` backgrounded probe shells orphaned
  // under the Claude Code harness (no async wake to join them), so the gate must deny its
  // backgrounding too. Evaluated HERE, before the `gh pr ready`/`merge`/`create` classification,
  // so a compound command that pairs a lifecycle verb with a backgrounded wait
  // (`gh pr create --repo other/x && node …/probe-copilot-review.mjs … &`) cannot short-circuit
  // past it via the create/ready ALLOW paths. The sanctioned wait is always a bounded FOREGROUND
  // inline probe (`probe-copilot-review.mjs` / `wait-pr-checks.mjs` with an explicit
  // --timeout <seconds>; `gh run watch`; the watch-cycle CLIs).
  if (inManagedRepo && commandContainsDetachedWaitTool(command)) {
    return {
      ruleId: "COPILOT-FOLLOWUP-WAIT-TOOLS",
      reason:
        "COPILOT-FOLLOWUP-WAIT-TOOLS: wait only through a bounded FOREGROUND probe (scripts/github/" +
        "probe-copilot-review.mjs or scripts/github/wait-pr-checks.mjs with an explicit " +
        "--timeout <seconds>; scripts/loop/detect-copilot-loop-state.mjs one-shot; dev-loops-run cli/index.mjs loop watch-cycle; " +
        "gh run watch; for a local, non-GitHub condition dev-loops-run --repo-root <checkout> cli/index.mjs loop wait-until " +
        "--timeout <seconds> -- <probe command>) — nohup/disown/tmux/screen detach, while-sleep-poll loops, and bare-`&` " +
        "backgrounding of a probe/wait script are barred for the coordinator and every subagent (a " +
        "backgrounded wait orphans under Claude Code, which has no async wake to join it).",
    };
  }

  // OPS-NO-TIMEOUT-WRAPPER: `timeout N <sanctioned command>` hides the `dev-loops-run` head from operator allow rules
  // (issue 2755). Sanctioned wait tools bound themselves with `--timeout <seconds>`.
  if (inManagedRepo && commandContainsTimeoutWrappedSanctionedTool(command)) {
    return {
      ruleId: "OPS-NO-TIMEOUT-WRAPPER",
      reason:
        "OPS-NO-TIMEOUT-WRAPPER: do not wrap sanctioned dev-loops commands in `timeout N`: it is blocked because the wrapper hides the " +
        "`dev-loops-run` head from operator allow rules. Run the command bare. Wait/probe tools bound " +
        "themselves with `--timeout <seconds>`; other commands rely on the harness tool-call timeout.",
    };
  }

  // OPERATOR-DECISION-RECORDER: the recorder runs only through its `permissions.ask` rules, which match
  // one spelling (`dev-loops-run cli/index.mjs decision record ...`). A subagent never
  // runs it (the operator's approval prompt is for the main agent's call), and any other spelling would
  // skip the ask rule.
  const recorder = classifyDecisionRecorderCommand(command);
  if (recorder !== null && (typeof role === "string" || !recorder.canonical)) {
    return {
      ruleId: "OPERATOR-DECISION-RECORDER",
      reason:
        "OPERATOR-DECISION-RECORDER: `decision record` runs only from the main agent as " +
        "`dev-loops-run cli/index.mjs decision record ...` from the checkout, the plain prefix the operator's permission prompt matches. " +
        "A subagent returns the needed decision in its hand-back, and the orchestrator asks the operator and runs the recorder. " +
        "The `--repo-root` spelling, `node`, `bun`, the `scripts/github/record-operator-decision.mjs` path, `.claude/bin/dev-loops-run`, bare `dev-loops`, quoted or escaped words and extra whitespace are denied. If the command only quotes the recorder as data, rephrase it or move the text into a file.",
    };
  }

  // SUBISSUE-NO-ADHOC-BYPASS: ad-hoc `gh api` writes to the target repo's sub-issue endpoints.
  // Actor-independent (no reserved direct path). Gated on the target repo: the absolute slug-embedded
  // form identifies the target repo; the bare relative form (`gh api issues/5/sub_issues`) resolves
  // against the cwd repo, so it is in scope only when running in the target repo (mirrors the
  // explicit-`--repo`/cwd-target posture).
  if (inManagedRepo && commandContainsSubIssueAdHocBypass(command, managedSlug)) {
    return {
      ruleId: "SUBISSUE-NO-ADHOC-BYPASS",
      reason:
        "SUBISSUE-NO-ADHOC-BYPASS: ad-hoc `gh api` writes to the target repo's sub_issues endpoint are " +
        "blocked. Manage sub-issues via the sanctioned manage-sub-issues wrapper instead.",
    };
  }

  // COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER: ad-hoc thread-resolution writes — raw `gh api` POST
  // to pulls/<n>/comments/<m>/replies, or a `gh api graphql` resolveReviewThread mutation (the Rest
  // path names the target repo; the graphql form has no path-host repo, so it is scoped to the cwd
  // repo). Actor-independent: reply through reply-resolve-review-thread(s).mjs.
  if (inManagedRepo && (commandContainsReplyResolveBypass(command, managedSlug) || commandContainsGraphqlResolveReviewThread(command))) {
    return {
      ruleId: "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
      reason:
        "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER: ad-hoc thread-reply mutations are blocked. Resolve review " +
        "threads via scripts/github/reply-resolve-review-thread.mjs (one thread) or " +
        "reply-resolve-review-threads.mjs (multiple threads, --message-map), not raw gh api/graphql. " +
        "To reopen a wrongly resolved thread, the orchestrator or dev-loop coordinator runs " +
        "scripts/github/unresolve-review-thread.mjs (never raw unresolveReviewThread).",
    };
  }

  // COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY: ad-hoc review requests (raw `gh api` writes to
  // pulls/<n>/requested_reviewers for any login, or a bare `/copilot` comment summon) are denied for every actor.
  // Copilot: request-copilot-review.mjs. Human reviewer: `gate offer-human-handoff --request-review` (orchestrator-owned).
  if (inManagedRepo && (commandContainsCopilotRequestBypass(command, managedSlug) || commandContainsCopilotSummonComment(command))) {
    return {
      ruleId: "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
      reason:
        "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY: ad-hoc review requests are blocked. Request Copilot " +
        "via scripts/github/request-copilot-review.mjs. The orchestrator requests a human reviewer via " +
        "`dev-loops-run cli/index.mjs gate offer-human-handoff --request-review <login> --repo <owner/name> --pr <n>` " +
        "after operator confirmation. Do not write requested_reviewers or post a literal " +
        "/copilot comment.",
    };
  }

  // ADR-TRIPWIRE-STANDING-WAIVER: raw PR/issue body writes (`gh pr edit --body`/`--body-file`, a `gh api`
  // write of a body field or --input to pulls/<n> or issues/<n>, a graphql updatePullRequest) are the path that carries an `adr-tripwire:allow` waiver
  // line. Actor-independent defense in depth: the agent and the operator share one GitHub credential,
  // so the sanctioned writers (which refuse a hand-written waiver line) are the only body route. The operator edits in the GitHub UI.
  if (inManagedRepo && (commandContainsRawPrBodyEdit(command, managedSlug) || commandContainsRawPrBodyApiWrite(command, managedSlug))) {
    return {
      ruleId: "ADR-TRIPWIRE-STANDING-WAIVER",
      reason:
        "ADR-TRIPWIRE-STANDING-WAIVER: raw `gh pr edit` body writes and `gh api` body writes to pulls/<n> or issues/<n> are blocked. Edit a PR body through the launcher " +
        "(`dev-loops-run cli/index.mjs pr edit`), which refuses a hand-written adr-tripwire:allow line. Edit an issue body " +
        "through `dev-loops-run cli/index.mjs issue edit`. No agent writes the ADR tripwire waiver: add a decision record, " +
        "or the operator edits the PR body in the GitHub UI.",
    };
  }

  // `git stash` writes to `refs/stash`, one ref shared by every worktree over this repo's single
  // `.git` directory — a stash from one worktree can pop into another's. Block it outright on the
  // target repo; see skills/docs/worktree-guidance.md#never-git-stash-in-a-shared-git-layout for the
  // stash-free alternative (git diff / a patch file / a scratch checkout).
  if (commandContainsGitStash(command) && inManagedRepo) {
    return {
      ruleId: "WORKTREE-NO-STASH",
      reason:
        "git stash blocked: refs/stash is shared across every worktree over this repo's one .git directory, " +
        "so a stash can pop into a different worktree. Use `git diff` (or `git diff --staged`), save changes " +
        "to a patch file, or use a separate scratch worktree instead of stashing.",
    };
  }
  // WORKTREE-SUBAGENT-PUSH-GUARD: a subagent never force-pushes, deletes a remote ref, skips hooks or overrides the default-branch guard on push; the orchestrator runs only the forms that MAIN-AGENT-ORCHESTRATOR-PUSH names.
  if (typeof role === "string" && inManagedRepo && commandContainsGuardedGitPush(command)) {
    return {
      ruleId: "WORKTREE-SUBAGENT-PUSH-GUARD",
      reason:
        "git push blocked: a subagent does not run a force push, a delete, `--no-verify`, a `core.hooksPath` override, a `+` or `:` refspec, " +
        "or a `DEVLOOPS_ALLOW_MAIN=` override. The orchestrator runs only the forms that MAIN-AGENT-ORCHESTRATOR-PUSH names, so hand back to it.",
    };
  }
  // MAIN-AGENT-ORCHESTRATOR-PUSH: the main agent never bypasses the default-branch guard on push; the pre-push hook refuses every other push to the default branch.
  if (role === null && inManagedRepo && commandContainsGuardBypassGitPush(command)) {
    return {
      ruleId: "MAIN-AGENT-ORCHESTRATOR-PUSH",
      reason:
        "git push blocked (MAIN-AGENT-ORCHESTRATOR-PUSH): a main agent push never bypasses the default-branch guard, so drop `DEVLOOPS_ALLOW_MAIN=`, `--no-verify` and any `core.hooksPath` override. " +
        "Run `git -C <worktree> push --force-with-lease origin <lane-branch>` or `git push origin v<version>`.",
    };
  }
  // Subagent-scoped external-write guard: block ad-hoc `gh issue create`/`comment`/`edit` and `gh pr comment` on the
  // target repo from a subagent, so external writes flow through the sanctioned node wrappers. The main-agent/operator
  // path (role null) is unaffected. A subagent's raw `gh issue create` is checked here, before RAW-GH-WRAPPER-ONLY, so it
  // keeps this terminal stop (issue creation is orchestrator-owned); every other raw form is checked after that rule.
  const subagentExternalWriteDeny = (anyRepo = false) => {
    if (typeof role !== "string" || !commandContainsRawExternalWrite(command)) return null;
    // The cwd repo IS the managed/target repo exactly when inManagedRepo.
    const cwdTargets = inManagedRepo;
    // Scope PER segment, mirroring the `gh pr create` block: in scope when no explicit --repo and
    // cwd is the target, or an explicit --repo/-R equals the managed slug. An explicit repo that is
    // PROVEN foreign (managedSlug resolves and differs) passes through; otherwise (managedSlug
    // unresolvable) we cannot prove the explicit repo is foreign, so a managed context fails closed
    // (in scope). DENY if ANY external-write segment is in scope.
    const anyWriteInScope = anyRepo || extractRepoFlagsFromExternalWriteSegments(command).some((seg) =>
      seg.explicitRepo == null
        ? cwdTargets
        : managedSlug !== null
          ? seg.explicitRepo.toLowerCase() === managedSlug
          : inManagedContext,
    );
    if (!anyWriteInScope) return null;
    // Inline deny with no registered rule ID (see BASH_GATE_RULES).
    return {
      ruleId: null,
      reason: withHookMarker("SUBAGENT_EXTERNAL_WRITE",
        "Ad-hoc GitHub issue/PR creation, comments, and edits from a subagent are blocked. Issue creation is reserved for " +
        "the main agent, which runs scripts/github/create-issue.mjs. Use the sanctioned " +
        "node wrappers instead — gate-verdict comments via scripts/github/upsert-checkpoint-verdict.mjs, " +
        "review-thread replies via scripts/github/reply-resolve*.mjs, board sync, issue comments via " +
        "scripts/github/comment-issue.mjs, or issue-body edits via scripts/github/edit-issue.mjs."),
    };
  };
  if (typeof role === "string" && inManagedContext
    && ["create", "new"].some((verb) => commandContainsGhSubcmdVerb(command, "issue", verb))) {
    const denied = subagentExternalWriteDeny(true);
    if (denied) return denied;
  }
  // RAW-GH-WRAPPER-ONLY: every actor (a `subagentOnly` row: subagents only), any `--repo`, because each wrapper takes `--repo`.
  const rawGh = inManagedContext
    ? RAW_GH_WRAPPERS.find(({ subcmd, verb, aliases = [], subagentOnly = false }) =>
      (!subagentOnly || typeof role === "string")
      && [verb, ...aliases].some((name) => commandContainsGhSubcmdVerb(command, subcmd, name)))
    : undefined;
  // The read-side check: a raw issue or PR read that prints comment or review text (ADR 4109).
  const commentReadForm = inManagedContext && !rawGh ? rawGhCommentReadForm(command) : null;
  if (rawGh || commentReadForm) {
    return {
      ruleId: "RAW-GH-WRAPPER-ONLY",
      reason: rawGh
        ? `RAW-GH-WRAPPER-ONLY: raw \`gh ${rawGh.subcmd} ${rawGh.verb}\` is blocked because \`${rawGh.wrapper}\` is the sanctioned wrapper. Run it through \`dev-loops-run\`; it takes \`--repo\`.`
        : "RAW-GH-WRAPPER-ONLY: a raw `gh issue view`, `gh issue list` or `gh pr view` that prints comments or reviews is blocked because comment and review text is untrusted and reaches an agent only through a wrapper. Run the wrapper through `dev-loops-run`; it takes `--repo`.",
      // The marker line names this row's wrapper, not the rule's generic form.
      form: commentReadForm ?? `dev-loops-run ${rawGh.wrapper}${rawGh.flags ? ` ${rawGh.flags}` : ""}`,
    };
  }
  const subagentWriteDeny = subagentExternalWriteDeny();
  if (subagentWriteDeny) return subagentWriteDeny;
  // Scan ALL shell segments — the PreToolUse gate blocks pre-emptively, so a gated verb in any
  // segment (even after `&&` or `;`) must be caught. This differs from the Pi extension's
  // post-execute `isGhPrReadyCommand`/`isGhPrMergeCommand` which scan only the first segment
  // (correct there: `false && gh pr ready 42` short-circuits so ready never ran).
  const isReady = commandContainsGhPrReady(command);
  const isMerge = commandContainsGhPrMerge(command);
  const isCreate = commandContainsGhPrCreate(command);

  // STOP-HUMAN-MERGE-001: when the repo resolves `autonomy.humanMergeOnly`, `gh pr merge` is
  // refused actor-independently — the main agent is the actor that performs GitHub writes, so only an
  // actor-independent deny enforces the human-merge invariant (an agent-scoped deny would enforce
  // nothing on the main-agent write path).
  if (humanMergeOnly && isMerge && inManagedRepo) {
    return {
      ruleId: "STOP-HUMAN-MERGE-001",
      reason:
        "STOP-HUMAN-MERGE-001: this repo resolves autonomy.humanMergeOnly — the loop must stop at merge " +
        "for a human action; the agent MUST NOT run `gh pr merge`. Leave the PR merge-ready and a human " +
        "merges it.",
    };
  }

  // The `gh api` merge endpoint and the two GraphQL merge mutations bypass merge-pr.mjs the same way a raw `gh pr merge` does.
  if (inManagedRepo && commandContainsGhApiMerge(command, managedSlug)) {
    return {
      ruleId: "RAW-GH-PR-MERGE-BYPASS",
      reason:
        "gh api merge blocked: a merge runs only through `scripts/github/merge-pr.mjs`, which the orchestrator runs. " +
        "The `pulls/<n>/merge` and `merges` endpoints and the `mergePullRequest`, `enablePullRequestAutoMerge` and `enqueuePullRequest` mutations bypass its preconditions (RAW-GH-PR-MERGE-BYPASS).",
    };
  }

  if (!isReady && !isMerge && !isCreate) {
    // The detached-wait deny (COPILOT-FOLLOWUP-WAIT-TOOLS) is evaluated earlier — actor-independently
    // and BEFORE this lifecycle-verb classification — so a compound command pairing a lifecycle verb
    // with a backgrounded wait cannot short-circuit past it through the create/ready ALLOW paths.
    return null;
  }

  // Raw `gh pr create` is blocked outright on the target repo (no PR number / gate evidence
  // exists yet): PR creation must flow through the canonical wrapper, which always drafts and
  // self-assigns. This closes the draft-first hole where raw `gh pr create` opens a ready PR.
  if (isCreate) {
    // The cwd repo IS the managed/target repo exactly when inManagedRepo.
    const cwdTargets = inManagedRepo;
    // Evaluate scope PER create segment, not just the first: a create is in scope when it
    // explicitly targets the repo, or (with no explicit --repo) the cwd is the repo. An explicit
    // `--repo <target>` is denied regardless of cwd — unless it is PROVEN foreign (managedSlug
    // resolves and differs); when managedSlug is unresolvable we cannot prove foreignness, so a
    // managed context fails closed (in scope). DENY if ANY create segment is in scope — otherwise a
    // leading out-of-scope create (`gh pr create --repo other/repo`) would short-circuit and shield
    // a later in-scope raw create (`&& gh pr create --fill`).
    const anyCreateInScope = extractRepoFlagsFromGhPrCreateSegments(command).some((seg) =>
      seg.explicitRepo == null
        ? cwdTargets
        : managedSlug !== null
          ? seg.explicitRepo.toLowerCase() === managedSlug
          : inManagedContext,
    );
    if (anyCreateInScope) {
      return {
        ruleId: "OPS-DRAFT-FIRST-PR",
        reason:
          "gh pr create blocked: open PRs via the canonical wrapper `node scripts/github/create-pr.mjs` " +
          "(a.k.a. `dev-loops-run cli/index.mjs pr create`), which always creates a draft and self-assigns. Raw `gh pr create` " +
          "defaults to ready-for-review and bypasses the draft-first contract (workflow.requireDraftFirst).",
      };
    }
    // The create is out of scope. Only allow outright when there is no ready/merge segment to
    // evaluate — otherwise fall through so a gated `gh pr ready`/`gh pr merge` in the same
    // compound command (e.g. `gh pr create --repo other/repo && gh pr merge 5`) is still gated
    // below rather than short-circuited.
    if (!isReady && !isMerge) {
      return null;
    }
  }
  // When both verbs appear in a compound command, the unconditional raw-merge refusal wins.
  const verb = isMerge ? "gh pr merge" : "gh pr ready";
  // Pass through only when EVERY gated verb segment is PROVEN foreign (explicit repo, managed slug
  // resolves, and demonstrably differs). A segment with no explicit repo, or an unresolvable managed
  // slug, is NOT proven foreign — fail closed (preserves the fail-closed default). Mirrors the
  // per-segment `.some()` scoping on the create/external-write paths: a proven-foreign FIRST segment
  // must not shield a later managed segment (`gh pr merge --repo other/x 1 && gh pr merge 2`).
  const gatedVerbSegments = [
    ...(isMerge ? extractRepoFlagsFromGhPrMergeSegments(command) : []),
    ...(isReady ? extractRepoFlagsFromGhPrReadySegments(command) : []),
  ];
  const allSegmentsProvenForeign =
    gatedVerbSegments.length > 0 &&
    gatedVerbSegments.every(
      (seg) =>
        seg.explicitRepo != null &&
        managedSlug !== null &&
        seg.explicitRepo.toLowerCase() !== managedSlug,
    );
  if (allSegmentsProvenForeign) {
    return null;
  }
  // Only gate within the managed repo.
  if (!inManagedRepo) {
    return null;
  }

  const prNumber = isMerge
    ? extractPrNumberFromGhPrMergeAnywhere(command)
    : extractPrNumberFromGhPrReadyAnywhere(command);
  if (prNumber === null) {
    // The verb's own rule owns this deny: the command names no PR number, so no rule more specific than the triggering verb can be attributed.
    return {
      ruleId: isMerge ? "RAW-GH-PR-MERGE-BYPASS" : "GATE-COMMENT-DRAFT-REQUIREMENTS",
      reason: `${verb} blocked: could not determine the PR number from the command. Include the PR number explicitly.`,
    };
  }

  // Raw `gh pr merge` is FORBIDDEN outright (RAW-GH-PR-MERGE-BYPASS): the only
  // sanctioned merge path is the wrapper, which enforces the mandatory approver,
  // merge class, and fresh-approval checks a bare evidence gate cannot. A
  // gate-passed raw merge would bypass all of those, so this denies
  // unconditionally (not only when evidence is missing) and points to the wrapper.
  // The wrapper's own internal `gh pr merge` is a child_process spawn, never a
  // Bash tool call, so it is never seen here.
  if (isMerge) {
    // This hook evaluates PreToolUse — BEFORE the Bash tool call runs. A compound command that
    // writes gate evidence (findings-log ledger, checkpoint verdict) and merges in the same call
    // is blocked here with the write never having executed. Hint the split when the command
    // carries an evidence-writing invocation alongside the merge.
    const alsoWritesEvidence = commandContainsEvidenceWrite(command);
    return {
      ruleId: "RAW-GH-PR-MERGE-BYPASS",
      reason:
        `gh pr merge is forbidden: route the merge through the sanctioned wrapper \`node scripts/github/merge-pr.mjs --repo <owner/name> --pr ${prNumber} --human-approved-by <login>\` (add \`--standing-authorization\` only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md)), which runs the full precondition set fail-closed (mandatory approver, merge class, fresh approval) — a raw \`gh pr merge\` bypasses those (RAW-GH-PR-MERGE-BYPASS).` +
        (gateError ? ` (pre-merge gate evidence check also failed: ${gateError})` : "") +
        (alsoWritesEvidence
          ? " This command also writes gate evidence, but hooks evaluate before the command runs — never chain an evidence write with the merge."
          : ""),
    };
  }

  // `gh pr ready` keeps its gate-conditional behavior.
  if (gateError) {
    return {
      ruleId: "GATE-COMMENT-DRAFT-REQUIREMENTS",
      reason: `${verb} blocked: draft-gate evidence check failed (${gateError}).`,
    };
  }
  if (!gatePassed) {
    return {
      ruleId: "GATE-COMMENT-DRAFT-REQUIREMENTS",
      reason: `gh pr ready blocked: no visible clean draft_gate checkpoint verdict comment found for PR #${prNumber}.`,
    };
  }

  return null;
}
