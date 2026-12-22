import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyDecisionRecorderCommand, commandContainsGuardBypassGitPush, commandContainsGuardedGitPush } from "../src/loop/bash-command-classify.mjs";
import {
  BASH_GATE_RULES,
  POLICY_HOOK_COMPLIANT_FORMS,
  RAW_GH_WRAPPERS,
  withHookMarker,
  decideBashGateDeny,
  decideMergePrOwnerDeny,
} from "../src/loop/bash-gate-decisions.mjs";

const TARGET = "mfittko/dev-loops";

// The gate's rule bodies and their reason texts moved out of the Claude seam into this shared
// module, so the move has to be PINNED rather than trusted: everything below freezes the ordered rule
// list, each rule's reason strings exactly as the module emits them, the two inline denies' place in
// the same ordered body, and the attribution each lifecycle verb gives a command that names no PR
// number. That covers every draft-gate gate-error suffix the `readyGate` probe adds to the ready and
// raw-merge denies (the raw-merge reason also carries an optional "also writes gate evidence" hint, so
// all four of its composed forms are pinned) and BOTH verbs' unparsable-PR attributions — the ready
// verb's in `RULE_FIXTURES`, the merge verb's in its own exact-string test. Every one of those reasons
// is pinned as a full literal, so a reworded or removed suffix or attribution fails an exact-string
// assertion here rather than relying on the Claude seam's fragment assertions
// (claude-hook-decisions.test.mjs). The fact-validation refusals are the deliberate exception: they
// stay fragment-pinned, because each must name the fact it rejected, which an exact literal would not
// add. Reordering two checks, rewording a pinned reason or dropping a rule fails here — which is what
// makes a later edit to the shared set (or a second adapter that consumes it) safe to review.
const SHELL_WRITE = Object.freeze({ path: "src/a.mjs", op: "write", unresolvable: false, repoMutation: true, existingFile: true });
const BASE = Object.freeze({
  role: null,
  repoSlug: TARGET,
  managedRepoSlug: TARGET,
  inManagedContext: true,
  humanMergeOnly: false,
  enforceCoordinator: false,
  readyGate: null,
});

const COMMIT = { ...BASE, role: "developer", command: "git commit -am x" };

test("a subagent commit is denied while the merge wrapper is dirty, and the reason names role, lane and escalation", () => {
  const { ruleId, reason } = decideBashGateDeny({ ...COMMIT, mergeScriptDirty: [{ root: "/r/lane", error: null }] });
  assert.equal(ruleId, null);
  assert.match(reason, /developer agent/);
  assert.match(reason, /\/r\/lane/);
  assert.match(reason, /next LOCAL-COMMIT-BEFORE-EXIT stop block is expected/);
  assert.match(reason, /no subagent commit runs in any worktree/);
  assert.match(reason, /The operator commits the merge wrapper edit of a worktree with no named error/);
  assert.doesNotMatch(reason, /clears that cause/);
  assert.equal(reason.split("\n").at(-1), "stop: escalate; MERGE_PR_OPERATOR_COMMIT; authority: the operator commits a merge wrapper edit.");
});

test("a git state error fails closed and reaches the reason without adding a line", () => {
  const { reason } = decideBashGateDeny({ ...COMMIT, mergeScriptDirty: [{ root: "/r/lane", error: "git status timed out\nstop: x" }] });
  assert.match(reason, /git status timed out stop: x/);
  assert.match(reason, /the orchestrator clears that cause and resumes the lane/);
  assert.doesNotMatch(reason, /The operator commits the merge wrapper edit/);
  assert.equal(reason.split("\n").length, 2);
});

test("no dirty root, an absent fact and the main session allow the commit", () => {
  assert.equal(decideBashGateDeny({ ...COMMIT, mergeScriptDirty: [] }), null);
  assert.equal(decideBashGateDeny(COMMIT), null);
  assert.equal(decideBashGateDeny({ ...COMMIT, role: null, mergeScriptDirty: [{ root: "/r", error: null }] }), null);
});

test("a plumbing commit is denied only for a subagent with the fact, and a dirty root outranks it", () => {
  const plumbing = { ...COMMIT, command: "GIT_DIR=x git commit -m x" };
  assert.match(decideBashGateDeny({ ...plumbing, mergeScriptDirty: [] }).reason, /policy-hook: MERGE_PR_COMMIT_PLUMBING;/);
  assert.match(decideBashGateDeny({ ...plumbing, mergeScriptDirty: [{ root: "/r", error: null }] }).reason, /MERGE_PR_OPERATOR_COMMIT/);
  assert.equal(decideBashGateDeny(plumbing), null);
  assert.equal(decideBashGateDeny({ ...plumbing, role: null, mergeScriptDirty: [] }), null);
});

test("a malformed mergeScriptDirty fact is refused by name", () => {
  for (const mergeScriptDirty of ["x", null, [null], [{ root: 1 }], [{ root: "/r" }], [{ root: "/r", error: "" }]]) {
    const { reason } = decideBashGateDeny({ ...COMMIT, mergeScriptDirty });
    assert.match(reason, /no valid mergeScriptDirty fact/, JSON.stringify(mergeScriptDirty));
    assert.match(reason, /HOOK_GUARD_FAILED/);
  }
});

const PUSH_REASON = "git push blocked: a subagent does not run a force push, a delete, `--no-verify`, a `core.hooksPath` override, a `+` or `:` refspec, or a `DEVLOOPS_ALLOW_MAIN=` override. The orchestrator runs only the forms that MAIN-AGENT-ORCHESTRATOR-PUSH names, so hand back to it.";
const MAIN_PUSH_REASON = "git push blocked (MAIN-AGENT-ORCHESTRATOR-PUSH): a main agent push never bypasses the default-branch guard, so drop `DEVLOOPS_ALLOW_MAIN=`, `--no-verify` and any `core.hooksPath` override. Run `git -C <worktree> push --force-with-lease origin <lane-branch>` or `git push origin v<version>`.";
const REQUEST_HELPER_REASON = "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY: ad-hoc review requests are blocked. Request Copilot via scripts/github/request-copilot-review.mjs. The orchestrator requests a human reviewer via `dev-loops-run cli/index.mjs gate offer-human-handoff --request-review <login> --repo <owner/name> --pr <n>` after operator confirmation. Do not write requested_reviewers or post a literal /copilot comment.";
const API_MERGE_REASON = "gh api merge blocked: a merge runs only through `scripts/github/merge-pr.mjs`, which the orchestrator runs. The `pulls/<n>/merge` and `merges` endpoints and the `mergePullRequest`, `enablePullRequestAutoMerge` and `enqueuePullRequest` mutations bypass its preconditions (RAW-GH-PR-MERGE-BYPASS).";

/**
 * One triggering fixture per registered rule, in EVALUATION ORDER — one entry per reason VARIANT, so
 * a rule with two actor-scoped reason texts (COORDINATOR-VERIFY-BOUNDARY) appears twice.
 */
const RULE_FIXTURES = [
  {
    id: "COORDINATOR-VERIFY-BOUNDARY",
    facts: { ...BASE, enforceCoordinator: true, role: "dev-loop", command: "bun run verify" },
    reason: "COORDINATOR-VERIFY-BOUNDARY: the dev-loop coordinator must not run code-verification/build commands inline. Delegate targeted checks to a fresh worker subagent (developer/fixer/quality), which reports back a compact pass/fail plus any failing-test names. Request local full-repository validation through `dev-loops-run cli/index.mjs gate resolve-validation` on a clean commit; when checking a pushed commit, prefer CI's structured conclusion (`gh pr checks` / scripts/github/detect-checkpoint-evidence.mjs) over a local run. See skills/docs/main-agent-contract.md.",
  },
  {
    // The same rule's gate-coordinator variant: the rule owns TWO reason texts, and a reason freeze
    // that pinned only the dev-loop one would let this half be reworded silently.
    id: "COORDINATOR-VERIFY-BOUNDARY",
    facts: { ...BASE, enforceCoordinator: true, role: "gate-coordinator", command: "bun run verify" },
    reason: "COORDINATOR-VERIFY-BOUNDARY: the gate coordinator must not run code-verification/build commands inline. Run the round's full validation through `dev-loops-run cli/index.mjs gate resolve-validation`; for any other check, stop and return a typed observation to the dev-loop coordinator (GATE-EXEC-GATE-COORDINATOR). See skills/docs/main-agent-contract.md.",
  },
  {
    id: "OPS-NO-INLINE-INTERPRETER",
    facts: { ...BASE, command: "node -e 'console.log(1)'" },
    reason: "OPS-NO-INLINE-INTERPRETER: inline interpreters (node -e/--eval/-p, python3 -c, bun -e/--eval/-p/--print, bun -, heredoc to node/python/bun) are barred in the dev-loop flow. Parse tool output via --jq/--silent and mutate files via the editor/patch tools or a --jq-composed --body-file, never an inline interpreter.",
  },
  {
    id: "COPILOT-FOLLOWUP-WAIT-TOOLS",
    facts: { ...BASE, command: "nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &" },
    reason: "COPILOT-FOLLOWUP-WAIT-TOOLS: wait only through a bounded FOREGROUND probe (scripts/github/probe-copilot-review.mjs or scripts/github/wait-pr-checks.mjs with an explicit --timeout <seconds>; scripts/loop/detect-copilot-loop-state.mjs one-shot; dev-loops-run cli/index.mjs loop watch-cycle; gh run watch; for a local, non-GitHub condition dev-loops-run --repo-root <checkout> cli/index.mjs loop wait-until --timeout <seconds> -- <probe command>, or a bounded local loop `for i in {1..<n>}; do test -s <file> && break; sleep <s>; done` with integer <n> and <s>, <n> times <s> at most 170, and only for/break/sleep/test/[/grep/pgrep/jq/echo commands) — nohup/disown/tmux/screen detach, other while-sleep-poll loops, and bare-`&` backgrounding of a probe/wait script are barred for the coordinator and every subagent (a backgrounded wait orphans under Claude Code, which has no async wake to join it).",
  },
  {
    id: "OPS-NO-TIMEOUT-WRAPPER",
    facts: { ...BASE, command: "timeout 30 dev-loops-run cli/index.mjs gate resolve-validation" },
    reason: "OPS-NO-TIMEOUT-WRAPPER: do not wrap sanctioned dev-loops commands in `timeout N`: it is blocked because the wrapper hides the `dev-loops-run` head from operator allow rules. Run the command bare. Wait/probe tools bound themselves with `--timeout <seconds>`; other commands rely on the harness tool-call timeout.",
  },
  {
    id: "OPERATOR-DECISION-RECORDER",
    facts: { ...BASE, role: "developer", command: "dev-loops-run cli/index.mjs decision record --repo o/n --target pr 5 --kind accept" },
    reason: "OPERATOR-DECISION-RECORDER: `decision record` runs only from the main agent as `dev-loops-run cli/index.mjs decision record ...` from the checkout, the plain prefix the operator's permission prompt matches. A subagent returns the needed decision in its hand-back, and the orchestrator asks the operator and runs the recorder. The `--repo-root` spelling, `node`, `bun`, the `scripts/github/record-operator-decision.mjs` path, `.claude/bin/dev-loops-run`, bare `dev-loops`, quoted or escaped words and extra whitespace are denied. If the command only quotes the recorder as data, rephrase it or move the text into a file.",
  },
  {
    id: "SUBISSUE-NO-ADHOC-BYPASS",
    facts: { ...BASE, command: "gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6" },
    reason: "SUBISSUE-NO-ADHOC-BYPASS: ad-hoc `gh api` writes to the target repo's sub_issues endpoint are blocked. Manage sub-issues via the sanctioned manage-sub-issues wrapper instead.",
  },
  {
    id: "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
    facts: { ...BASE, command: "gh api graphql -f query='mutation { resolveReviewThread }'" },
    reason: "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER: ad-hoc thread-reply mutations are blocked. Resolve review threads via scripts/github/reply-resolve-review-thread.mjs (one thread) or reply-resolve-review-threads.mjs (multiple threads, --message-map), not raw gh api/graphql. To reopen a wrongly resolved thread, any actor except a read-only role runs scripts/github/unresolve-review-thread.mjs (never raw unresolveReviewThread).",
  },
  {
    id: "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
    facts: { ...BASE, command: "gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent" },
    reason: REQUEST_HELPER_REASON,
  },
  {
    id: "ADR-TRIPWIRE-STANDING-WAIVER",
    facts: { ...BASE, command: "gh pr edit 5 --body hello" },
    reason: "ADR-TRIPWIRE-STANDING-WAIVER: raw `gh pr edit` body writes and `gh api` body writes to pulls/<n> or issues/<n> are blocked. Edit a PR body through the launcher (`dev-loops-run cli/index.mjs pr edit`), which refuses a hand-written adr-tripwire:allow line. Edit an issue body through `dev-loops-run cli/index.mjs issue edit`. No agent writes the ADR tripwire waiver: add a decision record, or the operator edits the PR body in the GitHub UI.",
  },
  {
    id: "WORKTREE-NO-STASH",
    facts: { ...BASE, command: "git stash" },
    reason: "git stash blocked: refs/stash is shared across every worktree over this repo's one .git directory, so a stash can pop into a different worktree. Use `git diff` (or `git diff --staged`), save changes to a patch file, or use a separate scratch worktree instead of stashing.",
  },
  {
    id: "WORKTREE-SUBAGENT-PUSH-GUARD",
    facts: { ...BASE, role: "developer", command: "git push --force origin b" },
    reason: PUSH_REASON,
  },
  {
    id: "MAIN-AGENT-ORCHESTRATOR-PUSH",
    facts: { ...BASE, command: "DEVLOOPS_ALLOW_MAIN=1 git push --force-with-lease origin main" },
    reason: MAIN_PUSH_REASON,
  },
  {
    id: "RAW-GH-WRAPPER-ONLY",
    facts: { ...BASE, command: "gh issue close 5" },
    reason: "RAW-GH-WRAPPER-ONLY: raw `gh issue close` is blocked because `scripts/github/edit-issue.mjs` is the sanctioned wrapper. Run it through `dev-loops-run`; it takes `--repo`.",
    form: "dev-loops-run scripts/github/edit-issue.mjs --state closed --reason completed",
  },
  {
    id: "STOP-HUMAN-MERGE-001",
    facts: { ...BASE, humanMergeOnly: true, command: "gh pr merge 5" },
    reason: "STOP-HUMAN-MERGE-001: this repo resolves autonomy.humanMergeOnly — the loop must stop at merge for a human action; the agent MUST NOT run `gh pr merge`. Leave the PR merge-ready and a human merges it.",
  },
  {
    id: "OPS-DRAFT-FIRST-PR",
    facts: { ...BASE, command: "gh pr create --fill" },
    reason: "gh pr create blocked: open PRs via the canonical wrapper `node scripts/github/create-pr.mjs` (a.k.a. `dev-loops-run cli/index.mjs pr create`), which always creates a draft and self-assigns. Raw `gh pr create` defaults to ready-for-review and bypasses the draft-first contract (workflow.requireDraftFirst).",
  },
  {
    id: "RAW-GH-PR-MERGE-BYPASS",
    facts: { ...BASE, command: "gh pr merge 5" },
    reason: "gh pr merge is forbidden: route the merge through the sanctioned wrapper `node scripts/github/merge-pr.mjs --repo <owner/name> --pr 5 --human-approved-by <login>` (add `--standing-authorization` only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md)), which runs the full precondition set fail-closed (mandatory approver, merge class, fresh approval) — a raw `gh pr merge` bypasses those (RAW-GH-PR-MERGE-BYPASS).",
  },
  {
    id: "RAW-GH-PR-MERGE-BYPASS",
    facts: { ...BASE, command: "gh api -X PUT repos/mfittko/dev-loops/pulls/5/merge" },
    reason: API_MERGE_REASON,
  },
  {
    id: "GATE-COMMENT-DRAFT-REQUIREMENTS",
    facts: { ...BASE, command: "gh pr ready 5" },
    reason: "gh pr ready blocked: no visible clean draft_gate checkpoint verdict comment found for PR #5.",
  },
  {
    // The same rule's PROBED-FAILURE variant: when the draft-gate guard ran and reported an error, the
    // ready deny names the evidence check instead of the missing comment. No fixture reached it, so a
    // reworded `draft-gate evidence check failed (...)` message used to leave every suite green.
    id: "GATE-COMMENT-DRAFT-REQUIREMENTS",
    facts: { ...BASE, command: "gh pr ready 5", readyGate: { passed: false, error: "draft-gate guard unavailable" } },
    reason: "gh pr ready blocked: draft-gate evidence check failed (draft-gate guard unavailable).",
  },
  {
    // The same rule's UNPARSABLE-PR variant: `gh pr ready` with no PR number reaches neither the
    // not-probed nor the probed-failure branch above, so the attribution has to come from the verb
    // alone. The Claude seam matched that attribution only as a fragment
    // (claude-hook-decisions.test.mjs), so pinning its complete text here gives the ready verb the
    // same freeze the merge verb's attribution has.
    id: "GATE-COMMENT-DRAFT-REQUIREMENTS",
    facts: { ...BASE, command: "gh pr ready" },
    reason: "gh pr ready blocked: could not determine the PR number from the command. Include the PR number explicitly.",
  },
  {
    // The raw-merge deny's probed-failure variant: the same `readyGate` error is appended as a suffix to
    // the merge reason, which no fixture pinned either. The merge verb keeps RAW-GH-PR-MERGE-BYPASS as
    // its rule id.
    id: "RAW-GH-PR-MERGE-BYPASS",
    facts: { ...BASE, command: "gh pr merge 5", readyGate: { passed: false, error: "draft-gate guard unavailable" } },
    reason:
      "gh pr merge is forbidden: route the merge through the sanctioned wrapper `node scripts/github/merge-pr.mjs --repo <owner/name> --pr 5 --human-approved-by <login>` (add `--standing-authorization` only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md)), which runs the full precondition set fail-closed (mandatory approver, merge class, fresh approval) — a raw `gh pr merge` bypasses those (RAW-GH-PR-MERGE-BYPASS)." +
      " (pre-merge gate evidence check also failed: draft-gate guard unavailable)",
  },
  {
    // The raw-merge deny's compound evidence-write variant (#1172): an evidence write chained with the
    // merge gets a THIRD reason suffix, which the Claude seam pinned only as a fragment. Pinning the
    // complete emitted reason here gives the hint the same freeze as every other variant, so rewording
    // or removing "never chain an evidence write with the merge" fails this table.
    id: "RAW-GH-PR-MERGE-BYPASS",
    facts: { ...BASE, command: "node scripts/loop/write-gate-findings-log.mjs --pr 5 && gh pr merge 5" },
    reason:
      "gh pr merge is forbidden: route the merge through the sanctioned wrapper `node scripts/github/merge-pr.mjs --repo <owner/name> --pr 5 --human-approved-by <login>` (add `--standing-authorization` only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md)), which runs the full precondition set fail-closed (mandatory approver, merge class, fresh approval) — a raw `gh pr merge` bypasses those (RAW-GH-PR-MERGE-BYPASS)." +
      " This command also writes gate evidence, but hooks evaluate before the command runs — never chain an evidence write with the merge.",
  },
  {
    // The raw-merge deny's LAST composed form: the `readyGate` failure suffix and the evidence-write
    // hint STACK, and their order is part of the emitted text. Pinning the composition freezes that
    // order, and completes the rule's four forms (plain, probe-failed, evidence-write, both).
    id: "RAW-GH-PR-MERGE-BYPASS",
    facts: {
      ...BASE,
      command: "node scripts/loop/write-gate-findings-log.mjs --pr 5 && gh pr merge 5",
      readyGate: { passed: false, error: "draft-gate guard unavailable" },
    },
    reason:
      "gh pr merge is forbidden: route the merge through the sanctioned wrapper `node scripts/github/merge-pr.mjs --repo <owner/name> --pr 5 --human-approved-by <login>` (add `--standing-authorization` only when a standing merge authorization is recorded for this repo in an accepted decision record (see Recorded standing authorization in skills/docs/merge-preconditions.md)), which runs the full precondition set fail-closed (mandatory approver, merge class, fresh approval) — a raw `gh pr merge` bypasses those (RAW-GH-PR-MERGE-BYPASS)." +
      " (pre-merge gate evidence check also failed: draft-gate guard unavailable)" +
      " This command also writes gate evidence, but hooks evaluate before the command runs — never chain an evidence write with the merge.",
  },
  {
    // OPS-EDITOR-TOOL-WRITES (issue 2683): the worker variant. The coordinator variant is an inline deny below.
    id: "OPS-EDITOR-TOOL-WRITES",
    facts: { ...BASE, role: "developer", command: "echo x > src/a.mjs", shellWrites: [SHELL_WRITE] },
    reason: "OPS-EDITOR-TOOL-WRITES denied: a developer or fixer writes repository files only with the Edit and Write tools, and this command writes \"src/a.mjs\" from the shell. Write the file with the Edit or Write tool.",
  },
  {
    id: "OPS-EDITOR-TOOL-WRITES",
    facts: { ...BASE, role: "fixer", command: "echo x > $out", shellWrites: [{ path: "$out", op: "write", unresolvable: true }] },
    reason: "OPS-EDITOR-TOOL-WRITES denied: a developer or fixer writes repository files only with the Edit and Write tools, and this command writes \"$out\" from the shell. The target cannot be resolved to a literal path, so rerun with a literal path: an absolute path, or a relative path after a `cd` joined to the write with `&&`. Write the file with the Edit or Write tool.",
  },
];

/** The inline denies: real denials that carry no registered rule ID, so they stay out of the list. */
const INLINE_FIXTURES = [
  {
    name: "coordinator shell write",
    denyId: "COORDINATOR_DELEGATION_BOUNDARY",
    facts: { ...BASE, role: "dev-loop", enforceCoordinator: true, command: "echo x > src/a.mjs", shellWrites: [SHELL_WRITE] },
    reason: "Coordinator write boundary: this command writes \"src/a.mjs\" from the shell. Delegate this edit to a fresh developer worker instead of writing it directly. See skills/docs/main-agent-contract.md.",
  },
  {
    name: "subagent ad-hoc external write",
    denyId: "SUBAGENT_EXTERNAL_WRITE",
    facts: { ...BASE, role: "developer", command: "gh issue comment 5 --body hi" },
    reason: "Ad-hoc GitHub issue/PR creation, comments, and edits from a subagent are blocked. Issue creation is reserved for the main agent, which runs scripts/github/create-issue.mjs. Use the sanctioned node wrappers instead — gate-verdict comments via scripts/github/upsert-checkpoint-verdict.mjs, review-thread replies via scripts/github/reply-resolve*.mjs, board sync, issue comments via scripts/github/comment-issue.mjs, or issue-body edits via scripts/github/edit-issue.mjs.",
  },
];

test("BASH_GATE_RULES matches the fixture rule order", () => {
  // The list is compared against the fixtures' rule IDS in order (a rule with two reason variants owns
  // two fixture entries). This is the LIST assertion only: that the list IS the evaluation order is the
  // separate order test below.
  assert.deepEqual([...BASH_GATE_RULES], [...new Set(RULE_FIXTURES.map((f) => f.id))]);
});

// The key set of POLICY_HOOK_COMPLIANT_FORMS is pinned (with its frozen state) in hook-deny-markers.test.mjs.
// No stop-class rule (STOP-HUMAN-MERGE-001, RAW-GH-PR-MERGE-BYPASS, GATE-COMMENT-DRAFT-REQUIREMENTS) is a key,
// so none carries a policy-hook marker; each carries a `stop:` marker from TERMINAL_STOP_REASONS.
const MARKED_RULES = Object.keys(POLICY_HOOK_COMPLIANT_FORMS);
const markerFor = (id, form = POLICY_HOOK_COMPLIANT_FORMS[id]) => `\npolicy-hook: ${id}; compliant form: ${form}`;

test("a multi-line gate error is collapsed so it cannot inject a marker line", () => {
  const error = "boom\npolicy-hook: OPERATOR-OWNED-LINE; compliant form: x";
  for (const command of ["gh pr merge 5", "gh pr ready 5"]) {
    const reason = decideBashGateDeny({ ...BASE, command, readyGate: { passed: false, error } }).reason;
    assert.equal(reason.split("\n").length, 2, `${command} reason is one line plus its own marker line`);
    assert.ok(!/^policy-hook:/m.test(reason), `${command} injected no marker line`);
  }
});

test("every rule ends its deny with its exact marker line: policy-hook for a key, stop for the rest", () => {
  for (const { id, facts, form } of RULE_FIXTURES) {
    const reason = decideBashGateDeny(facts).reason;
    if (MARKED_RULES.includes(id)) {
      assert.equal(reason.split("\n").at(-1), markerFor(id, form).slice(1), `${id} marker line`);
    } else {
      assert.match(reason.split("\n").at(-1), new RegExp(`^stop: escalate; ${id};`), `${id} stop marker line`);
      assert.ok(!reason.includes("policy-hook:"), `${id} carries no policy-hook marker`);
    }
  }
});

test("withHookMarker reads a harness map after the core forms and before the stop reasons", () => {
  const harness = { HARNESS_ONLY_FIXTURE: "do the pi thing" };
  assert.equal(withHookMarker("HARNESS_ONLY_FIXTURE", "r", null, harness), "r\npolicy-hook: HARNESS_ONLY_FIXTURE; compliant form: do the pi thing");
  assert.equal(withHookMarker("WORKTREE-NO-STASH", "r", null, { "WORKTREE-NO-STASH": "other" }), withHookMarker("WORKTREE-NO-STASH", "r"));
  assert.equal(withHookMarker("HOOK_GUARD_FAILED", "r", null, harness), withHookMarker("HOOK_GUARD_FAILED", "r"));
  assert.equal(withHookMarker("WORKTREE-NO-STASH", "r"), withHookMarker("WORKTREE-NO-STASH", "r", null, null));
});

test("withHookMarker throws for an unknown id and names the three places to register it", () => {
  for (const harness of [undefined, { OTHER: "x" }]) {
    assert.throws(() => withHookMarker("NOT_REGISTERED", "r", null, harness), /POLICY_HOOK_COMPLIANT_FORMS.*TERMINAL_STOP_REASONS.*harnessForms/);
  }
  assert.equal(Object.hasOwn(POLICY_HOOK_COMPLIANT_FORMS, "REVIEW_READ_BOUNDARY"), false);
});

test("every registered rule fires with its own id and its exact reason text", () => {
  for (const { id, facts, reason, form } of RULE_FIXTURES) {
    const decision = decideBashGateDeny(facts);
    assert.ok(decision, `${id} did not deny its own fixture — the rule moved, lost, or was reordered`);
    assert.equal(decision.ruleId, id, `${id} returned another rule's id`);
    assert.equal(decision.reason, withHookMarker(id, reason, form), `${id} reason text changed`);
  }
});

test("a raw requested_reviewers write is denied for a Copilot login and for a human login", () => {
  for (const login of ["copilot-pull-request-reviewer[bot]", "octocat"]) {
    const command = `gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=${login}`;
    const decision = decideBashGateDeny({ ...BASE, command });
    assert.ok(decision, `${login} was not denied`);
    assert.equal(decision.ruleId, "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY", `${login} rule id`);
    assert.equal(decision.reason, withHookMarker("COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY", REQUEST_HELPER_REASON), `${login} reason`);
  }
});

test("every listed rule id is a rule entry in skills/docs/required-rules.json", () => {
  // The list cannot grow a rule the registry does not own. Match the id as a PARSED entry, not as a
  // substring of the file: an id that merely appears in prose is not a registered rule.
  const rulesFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../skills/docs/required-rules.json");
  const registered = new Set(JSON.parse(fs.readFileSync(rulesFile, "utf8")).requiredRules.map((rule) => rule.id));
  for (const id of BASH_GATE_RULES) {
    assert.ok(registered.has(id), `${id} is not a rule entry in skills/docs/required-rules.json`);
  }
});

test("the inline denies carry no rule id and keep their exact reason text", () => {
  for (const { name, denyId, facts, reason } of INLINE_FIXTURES) {
    const decision = decideBashGateDeny(facts);
    assert.ok(decision, `${name} did not deny`);
    assert.equal(decision.ruleId, null, `${name} must not claim a registered rule id`);
    assert.equal(decision.reason, withHookMarker(denyId, reason), `${name} reason text changed`);
  }
});

/**
 * Every consecutive pair in `BASH_GATE_RULES`, with one command that trips BOTH bodies. A command
 * matching two rules must report the EARLIER one, so a hand-swapped pair of adjacent rule bodies
 * fails here even though each rule still matches its own fixture in `RULE_FIXTURES`.
 *
 * Each entry also carries a `laterOnly` command that trips ONLY the entry's `later` rule under the
 * entry's facts, so the table proves its own premise (both bodies still match) instead of assuming
 * it — a silently narrowed `later` predicate then fails here rather than weakening the pair check.
 */
const ORDER_PAIRS = [
  {
    earlier: "COORDINATOR-VERIFY-BOUNDARY",
    later: "OPS-NO-INLINE-INTERPRETER",
    facts: { ...BASE, enforceCoordinator: true, role: "dev-loop" },
    command: "bun run verify && node -e 'x'",
    laterOnly: "node -e 'console.log(1)'",
  },
  {
    earlier: "OPS-NO-INLINE-INTERPRETER",
    later: "COPILOT-FOLLOWUP-WAIT-TOOLS",
    command: "node -e 'x' && nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &",
    laterOnly: "nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &",
  },
  {
    earlier: "COPILOT-FOLLOWUP-WAIT-TOOLS",
    later: "OPS-NO-TIMEOUT-WRAPPER",
    command: "nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 & timeout 30 dev-loops-run cli/index.mjs gate resolve-validation",
    laterOnly: "timeout 30 dev-loops-run cli/index.mjs gate resolve-validation",
  },
  {
    earlier: "OPS-NO-TIMEOUT-WRAPPER",
    later: "OPERATOR-DECISION-RECORDER",
    facts: { ...BASE, role: "developer" },
    command: "timeout 30 dev-loops-run cli/index.mjs gate resolve-validation && dev-loops-run cli/index.mjs decision record --kind accept",
    laterOnly: "dev-loops-run cli/index.mjs decision record --kind accept",
  },
  {
    earlier: "OPERATOR-DECISION-RECORDER",
    later: "SUBISSUE-NO-ADHOC-BYPASS",
    facts: { ...BASE, role: "developer" },
    command: "dev-loops-run cli/index.mjs decision record --kind accept && gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6",
    laterOnly: "gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6",
  },
  {
    earlier: "SUBISSUE-NO-ADHOC-BYPASS",
    later: "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
    command: "gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6 && gh api graphql -f query='mutation { resolveReviewThread }'",
    laterOnly: "gh api graphql -f query='mutation { resolveReviewThread }'",
  },
  {
    earlier: "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER",
    later: "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
    command: "gh api graphql -f query='mutation { resolveReviewThread }' && gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent",
    laterOnly: "gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent",
  },
  {
    earlier: "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY",
    later: "ADR-TRIPWIRE-STANDING-WAIVER",
    command: "gh api -X POST repos/mfittko/dev-loops/pulls/5/requested_reviewers -f reviewers[]=copilot-swe-agent && gh pr edit 5 --body hello",
    laterOnly: "gh pr edit 5 --body hello",
  },
  {
    earlier: "ADR-TRIPWIRE-STANDING-WAIVER",
    later: "WORKTREE-NO-STASH",
    command: "gh pr edit 5 --body hello && git stash",
    laterOnly: "git stash",
  },
  {
    earlier: "WORKTREE-NO-STASH",
    later: "WORKTREE-SUBAGENT-PUSH-GUARD",
    facts: { ...BASE, role: "developer" },
    command: "git stash && git push --force origin b",
    laterOnly: "git push --force origin b",
  },
  {
    earlier: "WORKTREE-SUBAGENT-PUSH-GUARD",
    later: "MAIN-AGENT-ORCHESTRATOR-PUSH",
    facts: { ...BASE, role: "developer" },
    // The two rules own disjoint roles, so the later rule's own-command check runs as the main agent.
    laterFacts: { role: null },
    command: "DEVLOOPS_ALLOW_MAIN=1 git push origin b",
    laterOnly: "DEVLOOPS_ALLOW_MAIN=1 git push origin b",
  },
  {
    earlier: "MAIN-AGENT-ORCHESTRATOR-PUSH",
    later: "RAW-GH-WRAPPER-ONLY",
    facts: { ...BASE, role: null },
    command: "DEVLOOPS_ALLOW_MAIN=1 git push origin b && gh issue close 5",
    laterOnly: "gh issue close 5",
  },
  {
    earlier: "RAW-GH-WRAPPER-ONLY",
    later: "STOP-HUMAN-MERGE-001",
    facts: { ...BASE, humanMergeOnly: true },
    command: "gh issue close 5 && gh pr merge 5",
    laterOnly: "gh pr merge 5",
  },
  {
    earlier: "STOP-HUMAN-MERGE-001",
    later: "OPS-DRAFT-FIRST-PR",
    facts: { ...BASE, humanMergeOnly: true },
    command: "gh pr merge 5 && gh pr create --fill",
    laterOnly: "gh pr create --fill",
  },
  {
    earlier: "OPS-DRAFT-FIRST-PR",
    later: "RAW-GH-PR-MERGE-BYPASS",
    command: "gh pr create --fill && gh pr merge 5",
    laterOnly: "gh pr merge 5",
  },
  {
    earlier: "RAW-GH-PR-MERGE-BYPASS",
    later: "GATE-COMMENT-DRAFT-REQUIREMENTS",
    command: "gh pr merge 5 && gh pr ready 5",
    laterOnly: "gh pr ready 5",
  },
  {
    earlier: "GATE-COMMENT-DRAFT-REQUIREMENTS",
    later: "OPS-EDITOR-TOOL-WRITES",
    facts: { ...BASE, role: "developer", shellWrites: [SHELL_WRITE] },
    command: "gh pr ready 5",
    laterOnly: "echo x > src/a.mjs",
  },
];

/**
 * The one INLINE deny (no registered rule id) sits INSIDE the same ordered body: the subagent ad-hoc
 * external-write deny between WORKTREE-NO-STASH and STOP-HUMAN-MERGE-001. The pair
 * table above is asserted to cover exactly the registered consecutive pairs, so an inline deny cannot
 * ride in it; each entry here pins its deny's PLACE with two commands: one that also trips the
 * registered rule ABOVE it (that rule must still win) and one that also trips the registered rule BELOW
 * it (the inline deny must win, with `ruleId: null` and its own exact reason — which also proves the
 * inline body still matches, so the pairs above are real order tests).
 */
const INLINE_ORDER_PAIRS = [
  {
    name: "subagent ad-hoc external write",
    facts: { ...BASE, role: "developer", humanMergeOnly: true },
    above: { id: "WORKTREE-NO-STASH", command: "git stash && gh issue comment 5 --body hi" },
    below: { id: "STOP-HUMAN-MERGE-001", command: "gh issue comment 5 --body hi && gh pr merge 5" },
  },
];

test("rule order is the evaluation order, not just the list order", () => {
  // EVERY consecutive pair, not a sample: a command that matches two adjacent rules must report the
  // EARLIER one. A hand-swapped pair of `if` bodies then fails here even though `RULE_FIXTURES` still
  // sees each rule fire on its own isolated command.
  assert.deepEqual(
    ORDER_PAIRS.map(({ earlier, later }) => [earlier, later]),
    [...BASH_GATE_RULES].slice(0, -1).map((id, i) => [id, BASH_GATE_RULES[i + 1]]),
    "ORDER_PAIRS must cover exactly the consecutive pairs of BASH_GATE_RULES",
  );
  for (const { earlier, later, command, laterOnly, facts, laterFacts } of ORDER_PAIRS) {
    const entryFacts = facts ? { ...BASE, ...facts } : BASE;
    const decision = decideBashGateDeny({ ...entryFacts, command });
    assert.ok(decision, `${earlier} vs ${later}: the shared command denied nothing`);
    assert.equal(
      decision.ruleId,
      earlier,
      `${earlier} must beat ${later} — the two rule bodies are swapped or reordered`,
    );
    // The premise check that keeps the pair assertion meaningful: `laterOnly` must still trip the
    // LATER rule on its own, so the pair above is a real order test and not two dead bodies.
    assert.equal(
      decideBashGateDeny({ ...entryFacts, ...laterFacts, command: laterOnly }).ruleId,
      later,
      `${later} did not deny its own laterOnly command — the ${earlier} vs ${later} pair proves nothing`,
    );
  }
  // A consecutive-pair table cannot express NON-ADJACENT order, so these three stay: each command
  // pairs an EARLIER rule with a rule further down the list and must still report the earlier one.
  assert.equal(
    decideBashGateDeny({ ...BASE, command: "gh pr create --fill && node -e 'x'" }).ruleId,
    "OPS-NO-INLINE-INTERPRETER",
    "OPS-NO-INLINE-INTERPRETER (2) must beat OPS-DRAFT-FIRST-PR (10)",
  );
  assert.equal(
    decideBashGateDeny({ ...BASE, humanMergeOnly: true, command: "node -e 'x' && gh pr merge 5" }).ruleId,
    "OPS-NO-INLINE-INTERPRETER",
    "OPS-NO-INLINE-INTERPRETER (2) must beat STOP-HUMAN-MERGE-001 (9)",
  );
  assert.equal(
    decideBashGateDeny({ ...BASE, humanMergeOnly: true, command: "git stash && gh pr merge 5" }).ruleId,
    "WORKTREE-NO-STASH",
    "WORKTREE-NO-STASH (8) must beat STOP-HUMAN-MERGE-001 (9)",
  );
});

test("the inline denies keep their place inside the ordered body", () => {
  for (const { name, facts, above, below } of INLINE_ORDER_PAIRS) {
    const entryFacts = { ...BASE, ...facts };
    const inlineFixture = INLINE_FIXTURES.find((fixture) => fixture.name === name);
    const inlineReason = inlineFixture && withHookMarker(inlineFixture.denyId, inlineFixture.reason);
    assert.ok(inlineReason, `${name} needs an INLINE_FIXTURES entry so its reason text has one home`);
    assert.equal(
      decideBashGateDeny({ ...entryFacts, command: above.command }).ruleId,
      above.id,
      `the inline deny ${name} must not outrank ${above.id}`,
    );
    const belowDecision = decideBashGateDeny({ ...entryFacts, command: below.command });
    assert.ok(belowDecision, `${name} vs ${below.id}: the shared command denied nothing`);
    assert.equal(belowDecision.ruleId, null, `the inline deny ${name} must beat ${below.id} and claim no rule id`);
    assert.equal(belowDecision.reason, inlineReason, `the inline deny ${name} reason text changed`);
  }
});

test("every actor may run unresolve-review-thread, and a registered rule still applies to a chained command", () => {
  const command = "dev-loops-run scripts/github/unresolve-review-thread.mjs --repo mfittko/dev-loops --pr 5 --thread-id T1";
  for (const role of [null, "dev-loop", "developer", "fixer", "review", "gate-coordinator"]) {
    assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, `${role ?? "main agent"} unresolves a thread`);
  }
  assert.equal(decideBashGateDeny({ ...BASE, role: "fixer", command: `${command} && git stash` }).ruleId, "WORKTREE-NO-STASH");
});

test("an unparsable lifecycle verb is attributed to the verb's own rule", () => {
  // `gh pr merge` with no PR number never reaches the wrapper hint, so the rule has to name itself
  // from the verb alone — the attribution no PR-number branch owns.
  const decision = decideBashGateDeny({ ...BASE, command: "gh pr merge" });
  assert.equal(decision.ruleId, "RAW-GH-PR-MERGE-BYPASS");
  assert.equal(decision.reason, withHookMarker("RAW-GH-PR-MERGE-BYPASS", "gh pr merge blocked: could not determine the PR number from the command. Include the PR number explicitly."));
});

const RAW_GH_CASES = [
  ["gh issue create --title x", "scripts/github/create-issue.mjs"],
  ["gh issue edit 5 --body-file b.md", "scripts/github/edit-issue.mjs --body-file"],
  ["gh issue close 5", "scripts/github/edit-issue.mjs --state closed --reason completed"],
  ["gh issue reopen 5", "scripts/github/edit-issue.mjs --state open"],
  ["gh label create rogue --color ff0000", "scripts/github/create-label.mjs --name"],
  ["gh run rerun 123 --failed", "scripts/github/rerun-failed-ci.mjs --pr <n> --head-sha <sha> --job <failed job> --reason <text>"],
];

test("RAW-GH-WRAPPER-ONLY denies each raw form for every actor and names the wrapper as the compliant form", () => {
  for (const [command, form] of RAW_GH_CASES) {
    const variants = [command, `${command} --repo other/repo`, `echo ok && ${command}`];
    for (const role of [null, "developer"]) {
      for (const variant of variants) {
        // A subagent's raw `gh issue create` keeps the terminal stop for every repo (see the test below).
        if (role && command.startsWith("gh issue create")) continue;
        if (!role && command.startsWith("gh run rerun")) continue; // subagentOnly row: the main agent keeps the raw form
        const decision = decideBashGateDeny({ ...BASE, role, command: variant });
        assert.equal(decision?.ruleId, "RAW-GH-WRAPPER-ONLY", `${role} ${variant}`);
        assert.equal(decision.reason.split("\n").at(-1), `policy-hook: RAW-GH-WRAPPER-ONLY; compliant form: dev-loops-run ${form}`);
      }
    }
  }
  assert.equal(RAW_GH_CASES.length, RAW_GH_WRAPPERS.length, "one case per table row");
});

test("a subagent's raw `gh issue create` keeps the terminal SUBAGENT_EXTERNAL_WRITE stop and role null gets the wrapper marker", () => {
  for (const command of ["gh issue create --title x", "gh issue new --title x", "echo ok && gh issue create --title x"]) {
    const subagent = decideBashGateDeny({ ...BASE, role: "developer", command });
    assert.equal(subagent?.ruleId, null, command);
    assert.match(subagent.reason, /stop: escalate; SUBAGENT_EXTERNAL_WRITE/, command);
    assert.match(subagent.reason, /reserved for the main agent, which runs scripts\/github\/create-issue\.mjs/, command);
    const orchestrator = decideBashGateDeny({ ...BASE, role: null, command });
    assert.equal(orchestrator?.ruleId, "RAW-GH-WRAPPER-ONLY", command);
    assert.equal(orchestrator.reason.split("\n").at(-1), "policy-hook: RAW-GH-WRAPPER-ONLY; compliant form: dev-loops-run scripts/github/create-issue.mjs");
  }
  // The stop holds for every `--repo`, including a foreign one.
  for (const command of ["gh issue create --repo other/repo --title x", "gh issue new -R other/repo --title x"]) {
    const foreign = decideBashGateDeny({ ...BASE, role: "developer", command });
    assert.match(foreign?.reason ?? "", /stop: escalate; SUBAGENT_EXTERNAL_WRITE/, command);
  }
  // Only create moves: a subagent's `gh issue edit` still gets the recoverable wrapper marker.
  assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command: "gh issue edit 5 --body-file b.md" })?.ruleId, "RAW-GH-WRAPPER-ONLY");
});

test("RAW-GH-WRAPPER-ONLY denies every gh run rerun form for a subagent and lets the main agent through", () => {
  for (const command of ["gh run rerun 123", "gh run rerun 123 --failed", "gh run rerun --job 456"]) {
    const decision = decideBashGateDeny({ ...BASE, role: "fixer", command });
    assert.equal(decision?.ruleId, "RAW-GH-WRAPPER-ONLY", command);
    assert.equal(decision.reason.split("\n").at(-1), "policy-hook: RAW-GH-WRAPPER-ONLY; compliant form: dev-loops-run scripts/github/rerun-failed-ci.mjs --pr <n> --head-sha <sha> --job <failed job> --reason <text>", command);
    assert.match(decision.reason, /raw `gh run rerun` is blocked/, command);
    assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null, command);
  }
});

test("RAW-GH-WRAPPER-ONLY lets every raw issue or PR read through, with or without comments or reviews", () => {
  const reads = [
    "gh pr view 3603 --json headRefOid",
    "gh pr view 3603",
    "gh pr view 3603 --json body,state",
    "gh issue view 3104 --json title,body,labels",
    "gh issue view 3104",
    "gh issue list --state open",
    "gh issue ls --state open",
    "gh pr view 3603 --json reviewDecision,reviewRequests",
    "gh pr view 3603 --json state && echo --comments",
    "gh issue list --json number,title",
    "dev-loops-run scripts/github/view-pr.mjs --pr 5 --json comments",
    "dev-loops-run scripts/github/view-issue.mjs --issue 5 --json comments",
    "gh pr list --json comments",
    "gh pr ls --json reviews",
    "gh pr status --json latestReviews",
    "gh pr status -c",
    "gh issue status --json comments",
    "gh issue list -c",
    "gh pr view 5 --json headRefOid & gh issue list",
    "gh issue list & gh pr view 5 --json headRefOid",
    "gh issue view 3906 --comments",
    "gh issue view 3906 -c",
    "gh issue view 3906 --json comments",
    "gh issue view 3906 --json=title,Comments",
    "gh issue view 3906 --json 'body,comments'",
    "gh pr view 3603 --comments",
    "gh pr view 3603 --json body,reviews",
    "gh pr view 3603 --json latestReviews",
    "echo ok && gh pr view 3603 --json reviews",
    "GH_REPO=o/r gh pr view 3603 --comments",
    "gh issue list --json number,comments",
    "gh issue ls --json comments",
    "gh issue view 3906 --comments=true",
    "gh issue view 3906 -c=true",
    "gh pr view 3603 --json=comments",
    "gh pr view 5 -c",
    "gh pr view 5 --repo other/repo --comments",
    "gh pr view 5 --comments & gh issue list",
    "gh issue list & gh issue view 3906 -c",
  ];
  for (const role of [null, "developer", "fixer", "dev-loop"]) {
    for (const command of reads) {
      assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, `${role} ${command}`);
    }
  }
});

test("RAW-GH-WRAPPER-ONLY denies gh's built-in alias verbs and names the row's wrapper", () => {
  for (const [command, form] of [
    ["gh issue new --title x", "scripts/github/create-issue.mjs"],
  ]) {
    const decision = decideBashGateDeny({ ...BASE, role: null, command });
    assert.equal(decision?.ruleId, "RAW-GH-WRAPPER-ONLY", command);
    assert.equal(decision.reason.split("\n").at(-1), `policy-hook: RAW-GH-WRAPPER-ONLY; compliant form: dev-loops-run ${form}`);
  }
});

test("RAW-GH-WRAPPER-ONLY lets the wrappers, wrapperless forms, help, data mentions and unmanaged repos through", () => {
  const allowed = [
    ...RAW_GH_WRAPPERS.flatMap(({ wrapper }) => [`dev-loops-run ${wrapper} --repo o/r`, `node ${wrapper} --repo o/r`]),
    "gh pr list --state open",
    "gh run watch 1",
    "gh run view 1",
    "gh search issues dedup",
    "grep 'gh issue view' file.md",
    ...RAW_GH_CASES.flatMap(([command]) => {
      const head = command.split(" ").slice(0, 3).join(" ");
      return [`${head} --help`, `${head} -h`];
    }),
  ];
  for (const role of [null, "developer"]) {
    for (const command of allowed) {
      assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, `${role} ${command}`);
    }
  }
  for (const [command] of RAW_GH_CASES) {
    assert.equal(decideBashGateDeny({ ...BASE, inManagedContext: false, managedRepoSlug: null, command }), null, command);
    if (command.startsWith("gh issue create")) continue;
    assert.equal(decideBashGateDeny({ ...BASE, role: "fixer", inManagedContext: false, managedRepoSlug: null, command }), null, `fixer ${command}`);
  }
});

test("an allowed command returns no decision", () => {
  assert.equal(decideBashGateDeny({ ...BASE, command: "gh pr ready 5", readyGate: { passed: true, error: null } }), null);
  assert.equal(
    decideBashGateDeny({ command: "ls", role: "dev-loop", repoSlug: null, managedRepoSlug: null, inManagedContext: false, humanMergeOnly: false, enforceCoordinator: false }),
    null,
  );
});

test("a missing or mistyped required fact is refused instead of defaulted (fail closed)", () => {
  // One case per failure shape: omitted, mistyped (a boolean given as its string form), and the two
  // ways `command` — the fact EVERY rule reads — can be wrong. The reason names the fact the caller
  // did not supply, so a validator relaxed to `typeof value !== "undefined"` fails here.
  const drop = (bag, ...names) => Object.fromEntries(Object.entries(bag).filter(([name]) => !names.includes(name)));
  const complete = { ...BASE, command: "gh pr merge 5" };
  const omitted = drop(complete, "enforceCoordinator");
  const misspelled = { ...drop(complete, "command"), cmd: "gh pr merge 5" };
  const cases = [
    ["enforceCoordinator omitted", omitted, "enforceCoordinator"],
    ["humanMergeOnly mistyped", { ...complete, humanMergeOnly: "false" }, "humanMergeOnly"],
    ["command misspelled `cmd`", misspelled, "command"],
    ["command undefined", { ...complete, command: undefined }, "command"],
    ["command not a string", { ...complete, command: null }, "command"],
  ];
  for (const [name, facts, missing] of cases) {
    const decision = decideBashGateDeny(facts);
    assert.ok(decision, `${name}: a missing fact must deny, never run the rules on a default`);
    assert.match(decision.reason, new RegExp(`supplied no valid ${missing} fact`));
    assert.equal(decision.ruleId, null);
  }
});

test("a null or absent facts bag is refused, never thrown on", () => {
  // A throw in a PreToolUse seam does not block the command, so the deny has to survive `null`.
  // `readyGate` is in the list too: it is a validated fact now, so the whole-bag refusal names it.
  const everyFact = ["command", "role", "repoSlug", "managedRepoSlug", "inManagedContext", "humanMergeOnly", "enforceCoordinator", "readyGate"];
  for (const bag of [undefined, null, {}]) {
    const decision = decideBashGateDeny(bag);
    assert.ok(decision, `facts ${String(bag)} must deny instead of throwing or allowing`);
    assert.equal(decision.ruleId, null);
    for (const fact of everyFact) assert.match(decision.reason, new RegExp(fact), `a whole-bag refusal must name ${fact}`);
  }
  // The argument-less spelling is the same call as the `undefined` bag above, asserted on its own
  // because it is the form a second adapter's missing facts resolver produces.
  assert.match(decideBashGateDeny().reason, /supplied no valid command/);
});

/**
 * `readyGate` input-form coverage (GATE-EXEC-REMEDIATION-SITE-QUERY, #3032): one test per accepted and
 * rejected form. `readyGate` is the adapter fact whose "not probed" value is meaningful, and it used to
 * be the ONE fact the required-fact check skipped — a malformed NON-null probe was silently read as "not
 * probed", so the deny misattributed the block to missing evidence instead of naming the bad fact.
 */
const READY_PROBE = { ...BASE, command: "gh pr ready 5" };

test("readyGate accepts null, its 'not probed' value", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: null });
  assert.equal(decision.ruleId, "GATE-COMMENT-DRAFT-REQUIREMENTS");
  assert.equal(decision.reason, withHookMarker("GATE-COMMENT-DRAFT-REQUIREMENTS", "gh pr ready blocked: no visible clean draft_gate checkpoint verdict comment found for PR #5."));
});

test("readyGate accepts an absent key, its other 'not probed' value", () => {
  const noReadyGate = { ...READY_PROBE };
  delete noReadyGate.readyGate;
  const decision = decideBashGateDeny(noReadyGate);
  assert.equal(decision.ruleId, "GATE-COMMENT-DRAFT-REQUIREMENTS");
  assert.equal(decision.reason, withHookMarker("GATE-COMMENT-DRAFT-REQUIREMENTS", "gh pr ready blocked: no visible clean draft_gate checkpoint verdict comment found for PR #5."));
});

test("readyGate accepts a well-formed passing probe", () => {
  assert.equal(decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: true, error: null } }), null);
});

test("readyGate accepts a well-formed failing probe", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: false, error: "draft-gate verdict missing" } });
  assert.equal(decision.ruleId, "GATE-COMMENT-DRAFT-REQUIREMENTS");
  assert.equal(decision.reason, withHookMarker("GATE-COMMENT-DRAFT-REQUIREMENTS", "gh pr ready blocked: draft-gate evidence check failed (draft-gate verdict missing)."));
});

test("a readyGate bag with no boolean `passed` is refused naming readyGate", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { ok: true } });
  assert.ok(decision, "a malformed probe must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

test("a readyGate probe whose `passed` is a string is refused naming readyGate", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: "true" } });
  assert.ok(decision, "a mistyped `passed` must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

test("a readyGate probe whose `error` is neither a string nor null is refused naming readyGate", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: false, error: 0 } });
  assert.ok(decision, "a mistyped `error` must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

test("a readyGate probe with a boolean `passed` but no `error` key is refused naming readyGate", () => {
  // The form where the error-presence requirement decides the outcome: a natural shape for an adapter
  // that reports only success. An absent `error` is malformed, never defaulted to null.
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: true } });
  assert.ok(decision, "an absent `error` must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

test("a non-object non-null readyGate probe is refused naming readyGate", () => {
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: "probe" });
  assert.ok(decision, "a non-object probe must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

test("a readyGate probe whose `error` is an empty string is refused naming readyGate", () => {
  // A well-formed failing probe with an empty message would otherwise be kept by `?? null` and then
  // read as "not probed" by the truthiness tests at both deny sites, misattributing the block.
  const decision = decideBashGateDeny({ ...READY_PROBE, readyGate: { passed: false, error: "" } });
  assert.ok(decision, "an empty `error` must deny instead of degrading to 'not probed'");
  assert.equal(decision.ruleId, null);
  assert.match(decision.reason, /supplied no valid readyGate fact/);
});

const RECORDER_TAIL = "decision record --repo o/n --target pr 5 --kind accept --head x --operator-answer-file a.json --body-file b.md";
const RECORDER_SPELLINGS = [
  `dev-loops-run --repo-root /w cli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops-run scripts/github/record-operator-decision.mjs --repo o/n`,
  `dev-loops-run --repo-root /w scripts/github/record-operator-decision.mjs --repo o/n`,
  `node scripts/github/record-operator-decision.mjs --repo o/n`,
  `bun /w/scripts/github/record-operator-decision.mjs --repo o/n`,
  `dev-loops-run cli/index.mjs decision "record" --repo o/n`,
  `dev-loops-run cli/index.mjs 'decision' record --repo o/n`,
  `dev-loops-run cli/index.mjs dec""ision record --repo o/n`,
  `dev-loops-run cli/index.mjs de\\cision record --repo o/n`,
  "dev-loops-run cli/index.mjs decision \\\nrecord --repo o/n",
  `dev-loops-run  cli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops-run\tcli/index.mjs ${RECORDER_TAIL}`,
  `dev-loops-run cli/index.mjs decision  record --repo o/n`,
  `dev-loops-run scripts/github/Record-Operator-Decision.mjs --repo o/n`,
  `dev-loops-run scripts/github/RECORD-OPERATOR-DECISION.MJS --repo o/n`,
  `dev-loops-run CLI/Index.mjs decision record --repo o/n`,
  `node scripts/github/Record-Operator-Decision.mjs --repo o/n`,
  `env node scripts/github/record-operator-decision.mjs --repo o/n`,
  `./scripts/github/record-operator-decision.mjs --repo o/n`,
  `node --loader ./l.mjs scripts/github/record-operator-decision.mjs --repo o/n`,
  `dev-loops-run cli/index.mjs Decision Record --repo o/n`,
  `cat $(node scripts/github/record-operator-decision.mjs --repo o/n)`,
  "cat `node scripts/github/record-operator-decision.mjs --repo o/n`",
  `diff <(node scripts/github/record-operator-decision.mjs --repo o/n) x`,
  `git rebase --exec 'node scripts/github/record-operator-decision.mjs --repo o/n' HEAD~1`,
  `git bisect run node scripts/github/record-operator-decision.mjs --repo o/n`,
  `git -c alias.r='!node scripts/github/record-operator-decision.mjs --repo o/n' r`,
  `git -c core.pager='node scripts/github/record-operator-decision.mjs --repo o/n' log`,
  `GIT_PAGER='node scripts/github/record-operator-decision.mjs --repo o/n' git log`,
  `git -c diff.external='node scripts/github/record-operator-decision.mjs' diff`,
  `git difftool --extcmd='node scripts/github/record-operator-decision.mjs' x`,
  `rg --pre scripts/github/record-operator-decision.mjs x .`,
];

test("every non-canonical recorder spelling is denied, with and without a subagent role", () => {
  for (const command of RECORDER_SPELLINGS) {
    for (const role of [null, "developer"]) {
      const decision = decideBashGateDeny({ ...BASE, role, command });
      assert.ok(decision, `${command} (role ${role})`);
      assert.match(decision.reason, /^OPERATOR-DECISION-RECORDER/);
    }
  }
});

test("a redirection beside the literal recorder words keeps the recorder deny", () => {
  for (const command of [
    "dev-loops-run cli/index.mjs 2>&1 decision record",
    "dev-loops-run --repo-root /w cli/index.mjs decision record 2>&1",
  ]) {
    for (const role of [null, "developer"]) {
      const decision = decideBashGateDeny({ ...BASE, role, command });
      assert.ok(decision, `${command} (role ${role})`);
      assert.match(decision.reason, /^OPERATOR-DECISION-RECORDER/);
    }
  }
});

// Issue 2500: a subagent Bash command that names the merge script is denied, `--check` included (the plain name check, issue 3744).
const MERGE_DENY_FORMS = [
  "dev-loops-run scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 2630 --human-approved-by mfittko",
  "dev-loops-run scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --check",
  "bun scripts/github/merge-pr.mjs --check --pr 5",
  'node "scripts/github/merge-pr.mjs" --pr 5',
  "node 'scripts/github/'merge-pr.mjs --pr 5",
  "bun --check scripts/github/merge-pr.mjs",
  "rg merge-pr scripts && node scripts/github/merge-pr.mjs --check",
  "node scripts/github/merge-pr.mjs --pr 5 {fd}>&2",
  "cat <<EOF\n$(node scripts/github/merge-pr.mjs --repo a/b --pr 5)\nEOF",
  "bash <<EOF\nnode scripts/github/merge-pr.mjs --pr 5\nEOF",
  'bash -c "node scripts/github/merge-pr.mjs --pr 5"',
  'node scripts/github/merge-""pr.mjs --pr 5',
  "node scripts/github/merge-''pr.mjs --pr 5",
  "node scripts/github/merge\\-pr.mjs --pr 5",
  "node scripts/github/merge-$''pr.mjs --pr 5",
  'node scripts/github/merge-$""pr.mjs --pr 5',
];

test("any subagent role is denied a command that runs the merge script, --check included (issue 2500)", () => {
  for (const role of ["dev-loop", "dev-loops:dev-loop", "gate-coordinator", "fixer", "review"]) {
    for (const command of MERGE_DENY_FORMS) {
      const d = decideBashGateDeny({ ...BASE, role, command });
      assert.ok(d, `${role}: ${command}`);
      assert.equal(d.ruleId, null);
      assert.equal(d.reason, decideMergePrOwnerDeny({ command, role }).reason);
      assert.match(d.reason, /orchestrator/);
    }
  }
});

// Issue 3605: every run form; issue 3744: every form whose text names the script, reads and data heredocs included.
const MERGE_SCRIPT = ["merge", "pr.mjs"].join("-");
const MERGE_PATH = `scripts/github/${MERGE_SCRIPT}`;
const MERGE_RUN_FORMS = [
  `node ${MERGE_PATH} --pr 5`,
  `bun ${MERGE_PATH} --pr 5`,
  `dev-loops-run ${MERGE_PATH} --pr 5`,
  `dev-loops-run --repo-root /w ${MERGE_PATH} --pr 5`,
  `${MERGE_PATH} --pr 5`,
  `./${MERGE_PATH} --pr 5`,
  ...[";", "&&", "||", "|", "(", "`"].map((sep) => `echo x ${sep} node ${MERGE_PATH} --pr 5`),
  ...[";", "&&", "||", "|", "(", "`"].map((sep) => `echo x ${sep} ${MERGE_PATH} --pr 5`),
  `node ${MERGE_PATH} --check --pr 5`,
  `dev-loops-run ${MERGE_PATH} --pr 5 --check`,
  `${MERGE_PATH} --check`,
  `echo x && dev-loops-run --repo-root /w ${MERGE_PATH} --check`,
  `bun ${MERGE_PATH.replace(".mjs", "")} --pr 5`,
  `dev-loops-run ${MERGE_PATH.replace(".mjs", "")} --pr 5`,
  `${MERGE_PATH.replace(".mjs", "")} --pr 5`,
  `bun "${MERGE_PATH}" --pr 5`,
  `bun ${MERGE_SCRIPT.replace("-", `-""`)} --pr 5`,
  `bun ${MERGE_SCRIPT.replace("-", "\\-")} --pr 5`,
  // A backslash-newline and a `$'...'` ANSI-C escape inside the name (draft_gate round 6).
  `node ${MERGE_PATH.replace("-", "-\\\n")} --check`,
  `node ${MERGE_PATH.replace("-p", () => "-$'\\x70'")} --check`,
  `node ${MERGE_PATH.replace("-", () => "$'\\x2d'")} --pr 5`,
  `node ${MERGE_PATH.replace("r.mjs", () => "$'\\162'.mjs")}`,
  // A literal `$'` opens no span in the shell, so an unquoted escaped letter in the name stays denied (draft_gate round 7).
  `echo '$'; node ${MERGE_PATH.replace("-pr", "-p\\r")}; echo ''`,
  `echo '$'; node ${MERGE_PATH.replace("e-", "\\e-")} #'`,
  `echo "$'"; node ${MERGE_PATH.replace("e-", "\\e-")}; echo "'"`,
  `# $'\nnode ${MERGE_PATH.replace("e-", "\\e-")} # '`,
  // A launcher word after a separator inside quotes stays denied.
  `echo "$(node ${MERGE_PATH} --pr 5)"`,
  `bash -c "echo x; node ${MERGE_PATH}"`,
  // Every quote and backslash is stripped, so no escaped-quote shape can flip quote pairing.
  `echo "a\\"b"; ${MERGE_PATH} --check; echo "c"`,
  `echo it\\'s; ${MERGE_PATH} --check; echo x\\'`,
  `echo "a\\\\"; ${MERGE_PATH} --check; echo "b"`,
  `echo 'a\\'; ${MERGE_PATH} --check; echo 'b'`,
  `echo $'a\\'b'; ${MERGE_PATH} --check; echo 'c'`,
  `'node' ${MERGE_PATH} --check`,
  `bun test ${MERGE_SCRIPT.replace(".mjs", "")}`,
  // Run forms across a newline (ADR 0331).
  `node\n${MERGE_PATH}`,
  `node \\\n  ${MERGE_PATH}`,
  // Backtick, subshell, process-substitution, keyword, locale-quote and wrapper forms (issue 3727).
  `echo \`node ${MERGE_PATH}\``,
  `echo "\`node ${MERGE_PATH}\`"`,
  `echo \`${MERGE_PATH}\``,
  `(node ${MERGE_PATH})`,
  `(${MERGE_PATH})`,
  `(cd /w && node ${MERGE_PATH} --check)`,
  `cat <(node ${MERGE_PATH})`,
  `if true; then node ${MERGE_PATH}; fi`,
  `for i in 1; do node ${MERGE_PATH}; done`,
  `! node ${MERGE_PATH}`,
  `node $"${MERGE_PATH}"`,
  `timeout 600 node ${MERGE_PATH} --check`,
  `timeout 60 node ${MERGE_PATH} --pr 5`,
  `nohup node ${MERGE_PATH}`,
  `sudo node ${MERGE_PATH}`,
  `xargs node ${MERGE_PATH}`,
  `time node ${MERGE_PATH}`,
  `nice node ${MERGE_PATH}`,
  // A wrapper value flag: its value is not the command word.
  `env -u X node ${MERGE_PATH}`,
  `sudo -u root node ${MERGE_PATH}`,
  `timeout -s KILL 5 node ${MERGE_PATH}`,
  `timeout -k 5s 10 node ${MERGE_PATH}`,
  `stdbuf -o L node ${MERGE_PATH}`,
  `exec -a foo node ${MERGE_PATH}`,
  `bash -c "timeout 5 node ${MERGE_PATH}"`,
  // Long value flags, positional durations and env -S payloads.
  `timeout --signal KILL 5 node ${MERGE_PATH}`,
  `timeout 5s node ${MERGE_PATH}`,
  `timeout 1m ${MERGE_PATH}`,
  `gtimeout 5s node ${MERGE_PATH}`,
  `sudo --user root node ${MERGE_PATH}`,
  `stdbuf --output L node ${MERGE_PATH}`,
  `time -o out node ${MERGE_PATH}`,
  `env -S "node ${MERGE_PATH}"`,
  `env -S 'node ${MERGE_PATH}'`,
  `env --split-string "node ${MERGE_PATH}"`,
  `env --split-string="node ${MERGE_PATH}"`,
  `echo ${MERGE_PATH}`,
  // Every `sed` form that names the script is denied (issue 3812): the Read tool is the compliant form.
  `sed -n 1,20p ${MERGE_PATH}`,
  `sed -n 1,20p \\\n  ${MERGE_PATH}`,
  `sed -n 1,20p "${MERGE_PATH}"`,
  `sed -n 187,230p ${MERGE_PATH}`,
  `sed -n 5p ${MERGE_PATH}`,
  `sed -n '1,20p' ${MERGE_PATH}`,
  `sed -n 1,20p ${MERGE_PATH} scripts/loop/copilot-pr-handoff.mjs`,
  `sed -n 1p ${MERGE_PATH} (x|-i)`,
  `sed -n 1p ${MERGE_PATH} A=$(printf ' -i')`,
  `sed -i s/a/b/ ${MERGE_PATH}`,
  `sed -n 1,20p ${MERGE_PATH} -i`,
  `sed -n 1,20p -i ${MERGE_PATH}`,
  `sed -e 1p ${MERGE_PATH}`,
  `sed -n 1e ${MERGE_PATH}`,
  `sed -n 0p ${MERGE_PATH}`,
  `sed -n "1,20p;w /tmp/x" ${MERGE_PATH}`,
  `sed 1,20p ${MERGE_PATH}`,
  `sed --in-place -n 1p ${MERGE_PATH}`,
  // An operand that expands at run time can supply `-i` (GNU sed permutes it).
  `sed -n 1p ${MERGE_PATH} $X`,
  `sed -n 1p ${MERGE_PATH} \${X}`,
  `sed -n 1p ${MERGE_PATH} $(printf -- -i)`,
  `sed -n 1p ${MERGE_PATH} \`printf -- -i\``,
  `sed -n 1p ${MERGE_PATH} {-i,}`,
  `sed -n 1p ${MERGE_PATH} [-]i`,
  `sed -n 1p ${MERGE_PATH} ?i`,
  `sed -n 1p ${MERGE_PATH} *i`,
  `sed -n 1p ${MERGE_PATH} ${MERGE_PATH}(e:'reply=-i':)`,
  `sed -n 1p ${MERGE_PATH} @(-i)`,
  `sed -n 1p ${MERGE_PATH} ~/x`,
  // A git subcommand outside the read-only list that names the script, and `-c`, which can run a pager or alias.
  `git -C /w add ${MERGE_PATH}`,
  `git add ${MERGE_PATH}`,
  `git -c core.pager=node show HEAD:${MERGE_PATH}`,
  // A name inside an env-assignment word or after an attached flag `=` never hides a run.
  `NODE_OPTIONS=--import=${MERGE_PATH} node x.mjs`,
  `node --import=${MERGE_SCRIPT} x.mjs`,
  `FOO=${MERGE_SCRIPT} node x.mjs`,
  `NODE_OPTIONS="--import=${MERGE_PATH} --no-warnings" node x.mjs`,
  `NODE_OPTIONS="--require ${MERGE_PATH} --enable-source-maps" node x.mjs`,
  // Issue 3744 bypass forms: an exec flag, a path-qualified tool or an env-assignment word can run the script.
  `rg --pre node . ${MERGE_PATH}`,
  `rg --pre=node . ${MERGE_PATH}`,
  `git grep -Onode x -- ${MERGE_PATH}`,
  `git grep --open-files-in-pager=node x -- ${MERGE_PATH}`,
  `git diff --ext-diff -- ${MERGE_PATH}`,
  `git show --textconv HEAD:${MERGE_PATH}`,
  `./cat ${MERGE_PATH}`,
  `tmp/x/rg ${MERGE_PATH}`,
  `GIT_PAGER="node ${MERGE_PATH}" git log`,
  `GIT_EXTERNAL_DIFF=node git diff --no-index ${MERGE_PATH} /dev/null`,
  `PAGER=node git log -- ${MERGE_PATH}`,
  `PATH=./tmp cat ${MERGE_PATH}`,
  `RIPGREP_CONFIG_PATH=tmp/rc rg x ${MERGE_PATH}`,
  `cat -A ${MERGE_PATH}`,
  // A word the shell expands can supply an exec flag or a command (issue 3744).
  `rg {--pre,node} . ${MERGE_PATH}`,
  `rg $(printf %s --pre) node . ${MERGE_PATH}`,
  `cat x<(node ${MERGE_PATH})`,
  `cat x\\>|node ${MERGE_PATH}`,
  // A read piped into an interpreter runs the script (issue 3744).
  `cat ${MERGE_PATH} | node`,
  `cat ${MERGE_PATH} | node --input-type=module`,
  `cat ${MERGE_PATH} | bun -`,
  `cat ${MERGE_PATH} | bash`,
  `ls ${MERGE_PATH} | xargs node`,
  `cd scripts/github && cat ${MERGE_SCRIPT} | node`,
  // A function, alias, hash or enable can rebind a read tool to an interpreter (issue 3744).
  `cat() { node "$@"; }; cat ${MERGE_PATH}`,
  `function cat { node "$@"; }; cat ${MERGE_PATH}`,
  `hash -p /usr/bin/node cat; cat ${MERGE_PATH}`,
  `alias cat=node; cat ${MERGE_PATH}`,
  // A heredoc body that can run stays denied.
  `eval "$(cat <<'EOF'\nnode ${MERGE_PATH}\nEOF\n)"`,
  `git commit -F - <<'EOF'\nfix ${MERGE_PATH}\nEOF`,
  // A script named only as an input redirect target stays denied.
  `node <${MERGE_PATH}`,
  `node < ${MERGE_PATH}`,
  // A trailing redirect on a data heredoc host keeps the deny.
  `git commit -m "$(cat <<'EOF'\nfix ${MERGE_PATH}\nEOF\n)" > tmp/x`,
  // A quoted prefix before `<(` does not hide the process substitution.
  `cat ''<(node ${MERGE_PATH})`,
  `cat "x"<(node ${MERGE_PATH})`,
  // Every rebinding form fails closed, also one inside a recursion.
  `cat(){ node "$@";}; cat ${MERGE_PATH}`,
  `cat ( ) { node "$@"; }; cat ${MERGE_PATH}`,
  `eval 'cat() { node "$@"; }'; cat ${MERGE_PATH}`,
  `. <(echo 'cat(){ node "$@";}'); cat ${MERGE_PATH}`,
  `cat() { node "$@"; }; echo \`cat ${MERGE_PATH}\``,
  `cat() { node "$@"; }; eval 'cat ${MERGE_PATH}; true'`,
  `functions[cat]='node "$@"'\ncat ${MERGE_PATH}`,
  // A later pipe stage that opens a `(` command, and a script named inside a substitution that feeds a pipe.
  `cd scripts/github && cat ${MERGE_SCRIPT} | head <(node --input-type=module)`,
  `cd scripts/github && cat ${MERGE_SCRIPT} | head <(node)`,
  `cd scripts/github && echo "$(cat ${MERGE_SCRIPT})" | node --input-type=module`,
  // An exempt read whose output feeds a `>(cmd)` process substitution in the same segment.
  `cat ${MERGE_PATH} > >(node)`,
  `cat ${MERGE_PATH} >(node)`,
  `rg -n x ${MERGE_PATH} > >(bash)`,
  `head -20 ${MERGE_PATH} 1> >(node)`,
  // A group or compound command piped as a whole into a stage outside the allowlist pipes every segment inside it.
  `{ cat ${MERGE_PATH}; } | node`,
  `{ cat ${MERGE_PATH}; } |& node`,
  `(cat ${MERGE_PATH}; true) | node`,
  `if true; then cat ${MERGE_PATH}; fi | node`,
  `for f in x; do cat ${MERGE_PATH}; done | node`,
  `while read; do cat ${MERGE_PATH}; done < x | node`,
  // A subscripted assignment can rebind a read tool.
  `BASH_CMDS[cat]=/usr/bin/node; cat ${MERGE_PATH}`,
  `commands[cat]=/usr/bin/node; cat ${MERGE_PATH}`,
  `galiases[cat]=node; cat ${MERGE_PATH}`,
  `x[1]=y; cat ${MERGE_PATH}`,
  // A builtin that assigns a subscripted name through an argument rebinds a read tool too.
  `printf -v BASH_CMDS[cat] /usr/bin/node; cat ${MERGE_PATH}`,
  `printf -v 'BASH_CMDS[cat]' /usr/bin/node; cat ${MERGE_PATH}`,
  `declare -n r=BASH_CMDS[cat]; r=/usr/bin/node; cat ${MERGE_PATH}`,
  `read -a BASH_CMDS[cat] <<< node; cat ${MERGE_PATH}`,
  // A subscripted name attached to a short option or built from a parameter rebinds a read tool too.
  `printf -vBASH_CMDS[cat] /usr/bin/node; cat ${MERGE_PATH}`,
  `n=BASH_CMDS; printf -v "$n[cat]" /usr/bin/node; cat ${MERGE_PATH}`,
  `read -raBASH_CMDS[cat] <<< node; cat ${MERGE_PATH}`,
  `grep -n 'a[0-9]' ${MERGE_PATH}`,
  // Groups, subshells, functions, substitutions, compound commands and payload words.
  `{ cat ${MERGE_PATH}; }`,
  `(cat ${MERGE_PATH})`,
  `f() { :; }; cat ${MERGE_PATH}`,
  `cat $(echo ${MERGE_PATH})`,
  `cat <(cat ${MERGE_PATH})`,
  `if true; then cat ${MERGE_PATH}; fi`,
  `cat ${MERGE_PATH} | tee /dev/null`,
  `bash -c 'cat ${MERGE_PATH}'`,
  // A segment that names the script only in an env word or a redirect target.
  `X=${MERGE_PATH}`,
  `<${MERGE_PATH}`,
  // Issue 3744: every shell read and data heredoc that names the script is denied; a subagent reads it with the Read tool.
  `rg "foo|${MERGE_SCRIPT}" cli/`,
  `grep -nE "(${MERGE_SCRIPT}|x)" cli/`,
  `rg -n "a|b" ${MERGE_PATH} scripts/loop/copilot-pr-handoff.mjs scripts/github/upsert-checkpoint-verdict.mjs`,
  `node scripts/x.mjs\ngrep -n ${MERGE_SCRIPT} cli/`,
  `bun test foo.test.mjs\nrg ${MERGE_SCRIPT.replace(".mjs", "")} cli/`,
  `cat \\\n  ${MERGE_PATH}`,
  `grep -n foo \\\n  ${MERGE_PATH}`,
  `git grep -n ${MERGE_SCRIPT} cli/`,
  `git grep ${MERGE_SCRIPT.replace(".mjs", "")} -- cli/`,
  `git show origin/main:docs/decisions/0249-subagent-${MERGE_SCRIPT.replace(".mjs", "")}-deny.md`,
  `git show origin/main:${MERGE_PATH}`,
  `git diff origin/main -- ${MERGE_PATH}`,
  // Git global options before the subcommand (`-C dir` is the reviewer form).
  `git -C /w show HEAD:${MERGE_PATH}`,
  `git -C /w diff origin/main -- ${MERGE_PATH}`,
  `git --no-pager log -- ${MERGE_PATH}`,
  `git -P log -- ${MERGE_PATH}`,
  `wc -l ${MERGE_PATH}`,
  `grep -n x ${MERGE_PATH}`,
  `rg ${MERGE_SCRIPT} cli/`,
  `grep -n node ${MERGE_PATH}`,
  `grep -n "node" ${MERGE_PATH}`,
  `rg -n bun ${MERGE_PATH}`,
  `git log --author node -- ${MERGE_PATH}`,
  `grep -n dev-loops-run ${MERGE_PATH}`,
  `echo '\`${MERGE_SCRIPT}\`'`,
  `echo \\\`${MERGE_SCRIPT}\\\``,
  `grep -nE "(${MERGE_SCRIPT})" cli/`,
  `cat ${MERGE_PATH}`,
  `head -20 ${MERGE_PATH}`,
  // A data heredoc and a commit message that name the script: a subagent writes the text with the Write tool and passes the file.
  `cat > tmp/notes.md <<'EOF'\nsee ${MERGE_PATH}\nEOF`,
  `git commit -m "$(cat <<'EOF'\nfix ${MERGE_PATH}\nEOF\n)"`,
  `rg -n x ${MERGE_PATH} | wc -l`,
  `cat ${MERGE_PATH} | head -20`,
];

test("every run form of the merge script is denied for a subagent (issue 3605)", () => {
  for (const command of MERGE_RUN_FORMS) {
    const d = decideMergePrOwnerDeny({ command, role: "developer" });
    assert.ok(d, command);
    assert.match(d.reason, /MERGE_PR_OWNER/);
  }
});

test("a merge-pr test file and a command that names no merge script are allowed for a subagent (issue 3744)", () => {
  for (const command of [
    `bun test test/github/${MERGE_SCRIPT.replace(".mjs", ".test.mjs")}`,
    `node --test test/github/${MERGE_SCRIPT.replace(".mjs", ".test.mjs")}`,
    "git show origin/main:docs/decisions/0297-subagent-may-run-merge-test-files.md",
  ]) {
    assert.equal(decideMergePrOwnerDeny({ command, role: "developer" }), null, command);
  }
});

test("the main agent keeps every run form of the merge script (issue 3605)", () => {
  for (const command of MERGE_RUN_FORMS) assert.equal(decideMergePrOwnerDeny({ command, role: null }), null, command);
});

test("the canonical spelling passes for the main agent and is denied for a subagent", () => {
  const command = `dev-loops-run cli/index.mjs ${RECORDER_TAIL}`;
  assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null);
  assert.match(decideBashGateDeny({ ...BASE, role: "developer", command }).reason, /^OPERATOR-DECISION-RECORDER/);
});

test("the PR body rule allows quoted literals and closed data heredocs", () => {
  for (const command of [
    "cat > tmp/x.mjs <<'EOF'\nxargs gh api repos/mfittko/dev-loops/issues/5 --input f.json\nEOF",
    "cat > tmp/x.mjs <<'EOF'\nxargs gh pr edit 5 --body-file b.md\nEOF",
    "printf '%s' 'xargs gh api repos/mfittko/dev-loops/issues/5 --input f.json'",
    "sed -i '' 's#a#gh pr edit 5 --body-file b.md#' tmp/x.md",
    "dev-loops-run cli/index.mjs pr create --title 'explain gh pr edit --body'",
    "gh api -X PUT repos/mfittko/dev-loops/rulesets/1 --input r.json",
    "printf '%s' 'xargs' 'gh pr edit 5 --body x'",
    "printf '%s' '--body=example gh pr edit 5 --body x'",
    "echo 'gh pr edit 5 --body x' | cat",
    "gh api -X PUT repos/mfittko/dev-loops/rulesets/1 '--input=my file.json'",
    "gh api -X PUT repos/mfittko/dev-loops/rulesets/1 --input r.json > response.json",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, command }), null, command);
  }
});

test("the PR body rule denies executable and unclassifiable shell text", () => {
  for (const command of [
    "gh pr edit 5 --body-file b.md",
    "echo x | xargs gh pr edit 5 --body-file b.md",
    "echo 'gh pr edit 5 --body x' | sh",
    "echo 'gh pr edit 5 --body x' | fish",
    "echo 'gh pr edit 5 --body x' | tcsh",
    "echo 'gh pr edit 5 --body x' | env -u NAME 'sh'",
    "gh pr edit 5 '--body=example text'",
    "bash -c 'gh pr edit 5 --body x'",
    'eval "gh api repos/mfittko/dev-loops/pulls/5 -f body=x"',
    'gh api --header="X-Note: some text" repos/mfittko/dev-loops/pulls/5 --input f.json',
    "gh api user && echo 'gh api repos/mfittko/dev-loops/pulls/5 --input f.json' | sh",
    "gh pr edit 5 --title x && echo 'gh pr edit 5 --body y' | sh",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, command })?.ruleId, "ADR-TRIPWIRE-STANDING-WAIVER", command);
  }
  const incomplete = "cat > tmp/x.mjs <<'EOF'\ngh pr edit 5 --body x";
  assert.equal(decideBashGateDeny({ ...BASE, command: incomplete })?.ruleId, "OPS-NO-INLINE-INTERPRETER");
});

test("quoted prose that mentions dev-loops-run and plain runner commands are not denied", () => {
  for (const command of [
    `git commit -m "docs: run dev-loops-run scripts/foo.mjs"`,
    `echo "use dev-loops-run scripts/a.mjs"`,
    `node scripts/github/validate-decision-records.mjs`,
    `node "$SCRIPT"`,
    `node $HOME/x.mjs`,
    `node 'scripts/foo.mjs'`,
    `dev-loops status`,
    `dev-loops-run --repo-root "/Users/me/My Projects/repo" scripts/loop/startup.mjs`,
    `dev-loops-run --repo-root /w scripts/loop/startup.mjs`,
    `dev-loops-run --repo-root "/Users/x/My Projects/repo" scripts/github/merge-pr.mjs --repo o/n --pr 5`,
    `bun x eslint *.mjs`,
    `node scripts/x.mjs *.mjs`,
    `node --no-warnings scripts/x.mjs *.mjs`,
    `node --test *.mjs`,
    `node cli/*.mjs gate resolve-validation`,
    `node scripts/*/validate-decision-records.mjs`,
    `node ~/tools/build.mjs`,
    `node ~/tools/build.mjs $OUT`,
    `node "$HOME/x.mjs" "$1"`,
    `bun run test:unit $FILE`,
    `dev-loops-run cli/index.mjs loop tmp/*`,
    `bun test packages/core/test/*decision*`,
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null, command);
  }
});

test("plain file commands on the recorder source are not denied, for the main agent and a subagent", () => {
  for (const command of ["git add scripts/github/record-operator-decision.mjs", "git diff -- scripts/github/record-operator-decision.mjs", "git log -- scripts/github/record-operator-decision.mjs", "rg foo scripts/github/record-operator-decision.mjs"]) {
    for (const role of [null, "developer"]) assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, command);
  }
});

test("plain file commands that quote the recorder cli are not denied; runner, launcher and nested-run spellings stay denied", () => {
  for (const command of ['grep -rn "dev-loops-run cli/index.mjs decision record" skills/', 'git commit -m "feat(cli): add dev-loops decision record"', "rg -n 'dev-loops decision record' docs/"]) {
    for (const role of [null, "developer"]) assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, command);
  }
  for (const command of [
    "node cli/index.mjs decision record --repo o/n",
    "dev-loops decision record --repo o/n",
    "dev-loops-run --repo-root /x cli/index.mjs decision record --repo o/n",
    "git -c alias.x='!dev-loops-run cli/index.mjs decision record' x",
    "rg --pre 'dev-loops-run cli/index.mjs decision record' x .",
    "grep -n x f; node cli/index.mjs decision record --repo o/n",
    "git submodule foreach 'dev-loops-run --repo-root /x cli/index.mjs decision record --repo o/n'",
    "git grep --open-files-in-pager='node cli/index.mjs decision record' x",
    "git filter-branch --tree-filter 'node cli/index.mjs decision record --repo o/n' HEAD",
    "git SUBMODULE foreach 'node scripts/github/record-operator-decision.mjs --repo o/n'",
    "git FILTER-BRANCH --tree-filter 'node scripts/github/record-operator-decision.mjs --repo o/n' HEAD",
    "git Filter-Branch --tree-filter 'node scripts/github/record-operator-decision.mjs --repo o/n' HEAD",
    "git Bisect run node scripts/github/record-operator-decision.mjs --repo o/n",
    "git send-email --to-cmd='node cli/index.mjs decision record --repo o/n' x",
    "git ls-remote --upload-pack='node cli/index.mjs decision record --repo o/n' .",
    "git fetch --upload-pack='node cli/index.mjs decision record --repo o/n' .",
    "git push --receive-pack='node cli/index.mjs decision record --repo o/n' .",
    "rg --pre scripts/github/record-operator-decision.mjs x .",
    "git rebase --exec 'node scripts/github/record-operator-decision.mjs' HEAD~1",
  ]) {
    for (const role of [null, "developer"]) assert.match(decideBashGateDeny({ ...BASE, role, command })?.reason ?? "", /^OPERATOR-DECISION-RECORDER/, command);
  }
});

// ADR 3355: read-only file commands that name or quote the recorder pass for every actor; the short exec flags are accepted residuals.
test("read-only commands that name or quote the recorder are allowed for every actor (ADR 3355)", () => {
  const R = "scripts/github/record-operator-decision.mjs";
  for (const command of [
    `grep -o foo ${R}`,
    `rg -o foo ${R}`,
    `rg -u foo ${R}`,
    `grep -x foo ${R}`,
    `rg -x foo ${R}`,
    `grep -n "dev-loops decision record" docs/x.md | sort -u`,
    `git log -u -- ${R}`,
    `git log --diff-filter=A -- ${R}`,
    `sed -n 1,20p ${R}`,
    `find scripts -name record-operator-decision.mjs`,
    `rg --pre-glob '*.md' foo ${R}`,
    `git --exec-path ${R}`,
    `f=scripts/loop/validate-coordinator-handback.mjs; node $f --help`,
    `node --test --test-name-pattern="carries the unobservable-request record" test/loop/detect-pr-gate-coordination-state.test.mjs 2>&1 | tail -40`,
    `git rebase -x 'node ${R}' HEAD~1`,
    `git clone -u 'node cli/index.mjs decision record --repo o/n' . x`,
    `git grep -O'node cli/index.mjs decision record' x`,
    `git difftool -x 'node ${R}' HEAD~1`,
  ]) {
    for (const role of [null, "developer"]) assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, `${command} (role ${role})`);
  }
});

test("the nested-run matcher is case-sensitive", () => {
  assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command: "git log --EXEC scripts/github/record-operator-decision.mjs" }), null);
});

test("a read-only grep that quotes launcher words passes for every actor", () => {
  const command = `grep -n "dev-loops-run\\|node scripts\\|cli/index.mjs" skills/docs/x.md`;
  for (const role of [null, "developer"]) assert.equal(decideBashGateDeny({ ...BASE, role, command }), null, role ?? "main");
});

test("an inline-code runner command is not classified as the recorder", () => {
  for (const command of [`node -e "console.log(1)"`, `bun -e 'console.log(1)'`, `node -p "1+1"`, `node --eval "x"`]) {
    assert.equal(classifyDecisionRecorderCommand(command), null, command);
  }
});

test("the canonical recorder with a trailing redirection is a prompt for the main agent and a deny for a subagent", () => {
  const command = `dev-loops-run cli/index.mjs decision record 2>&1`;
  assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null);
  assert.match(decideBashGateDeny({ ...BASE, role: "developer", command }).reason, /^OPERATOR-DECISION-RECORDER/);
});

test("scripts that only have `decision` in their name are not affected", () => {
  for (const command of ["dev-loops-run scripts/loop/check-judge-decision.mjs --file x.json", "dev-loops-run scripts/*/validate-decision-records.mjs"]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null, command);
  }
});

test("the canonical recorder inside a multi-segment command is denied", () => {
  for (const command of [`eval "x; dev-loops-run cli/index.mjs ${RECORDER_TAIL}"`, `bash -c "true; dev-loops-run cli/index.mjs ${RECORDER_TAIL}"`]) {
    assert.match(decideBashGateDeny({ ...BASE, role: null, command }).reason, /^OPERATOR-DECISION-RECORDER/, command);
  }
});

test("the recorder deny tells a quoting command to rephrase", () => {
  const { reason } = decideBashGateDeny({ ...BASE, role: null, command: `node scripts/github/record-operator-decision.mjs --repo o/n` });
  assert.match(reason, /If the command only quotes the recorder as data, rephrase it or move the text into a file\./);
});

test("a subagent command naming merge-preconditions.md is allowed (issue 2500)", () => {
  for (const command of [
    "git add skills/docs/merge-preconditions.md",
    "grep -n approve skills/docs/merge-preconditions.md",
    "rg -n approve .claude/skills/docs/merge-preconditions.md",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: "fixer", command }), null, command);
  }
});

const API_MERGE_DENIED = [
  "gh api -X PUT repos/mfittko/dev-loops/pulls/5/merge",
  "gh api pulls/5/merge",
  "gh api https://api.github.com/repos/mfittko/dev-loops/pulls/5/merge",
  "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
  "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
  "gh api graphql -f query='\nmutation {\n  mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId }\n}'",
  "gh api -X PUT repos/{owner}/{repo}/pulls/1/merge",
  "gh api repos/mfittko/dev-loops/pulls/1/merge/?x=1",
  "gh api -X PUT repos/{owner}/dev-loops/pulls/5/merge",
  "gh api -X PUT repos/mfittko/{repo}/pulls/5/merge",
  "gh api -X PUT repos/:owner/:repo/pulls/5/merge",
  "gh api repos/mfittko/dev-loops/merges -f base=main -f head=b",
  "gh api -X POST repos/{owner}/{repo}/merges",
  "gh api merges -f base=main -f head=b",
  "gh api graphql -f query='mutation { enqueuePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'",
];

test("a raw gh api merge form is denied for the main agent and a subagent with the escalate marker", () => {
  for (const role of [null, "developer"]) {
    for (const command of API_MERGE_DENIED) {
      const decision = decideBashGateDeny({ ...BASE, role, command });
      assert.equal(decision?.ruleId, "RAW-GH-PR-MERGE-BYPASS", `${role} ${command}`);
      assert.match(decision.reason, /merge-pr\.mjs/);
      assert.equal(decision.reason.split("\n").at(-1).startsWith("stop: escalate; RAW-GH-PR-MERGE-BYPASS"), true);
    }
  }
});

test("a REST gh api merge behind a shell keyword or in a subshell is denied", () => {
  for (const command of [
    "if true; then gh api -X PUT repos/mfittko/dev-loops/pulls/5/merge; fi",
    "(gh api -X PUT repos/mfittko/dev-loops/pulls/5/merge)",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command })?.ruleId, "RAW-GH-PR-MERGE-BYPASS", command);
  }
});

test("a gh api read, a graphql read and a proven-foreign merge path stay allowed", () => {
  for (const command of [
    "cat > f <<'EOF'\ngh api -X PUT repos/mfittko/dev-loops/pulls/5/merge\nEOF",
    "gh api repos/mfittko/dev-loops/pulls/5",
    "gh api repos/mfittko/dev-loops/pulls/5/reviews",
    "gh api graphql -f query='{ viewer { login } }'",
    "gh api repos/other/repo/pulls/5/merge",
    "gh api repos/other/{repo}/pulls/5/merge",
    "gh api repos/other/repo/merges",
    "gh api graphql -f query='{viewer{login}}' && rg mergePullRequest src/",
    `gh api graphql -f query='{viewer{login}}'; git commit -m "mention enablePullRequestAutoMerge"`,
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command }), null, command);
  }
});

test("a guarded subagent git push is denied with the escalate marker", () => {
  for (const command of [
    "git push --force origin b", "git push --force-with-lease origin b", "git push -f origin b", "git push -d origin b",
    "git push -fu origin b", "git push --delete origin b", "git push --no-verify origin b", "git push origin +b",
    "git push origin :b", "DEVLOOPS_ALLOW_MAIN=1 git push origin HEAD:main", "env DEVLOOPS_ALLOW_MAIN=1 git push origin main",
    "time git push --force origin x", "echo `git push -f origin x`",
    "if true; then git push --force origin b; fi", "{ git push -f origin b; }", "! git push -f origin b", "(git push --force origin b)",
    "timeout 120 git push --force-with-lease origin b", "stdbuf git push -f origin b",
    "command git push --force origin x", "exec git push --force origin x",
    "git push --dele origin b", "git push --de origin b", "git push --no-veri origin b", "git push --no-v origin b",
    "git -c core.hooksPath=/x push origin b", "git -ccore.hooksPath=/x push origin b",
  ]) {
    const decision = decideBashGateDeny({ ...BASE, role: "developer", command });
    assert.equal(decision?.ruleId, "WORKTREE-SUBAGENT-PUSH-GUARD", command);
    assert.match(decision.reason, /core\.hooksPath/, command);
    assert.equal(decision.reason.split("\n").at(-1).startsWith("stop: escalate; WORKTREE-SUBAGENT-PUSH-GUARD"), true, command);
  }
});

test("the legitimate subagent push and commit forms stay allowed", () => {
  for (const command of [
    "git push origin b", "git push -u origin b", "git push -q origin HEAD", "git push", "git -C /x push origin b",
    "git push origin abc123:refs/heads/b", "git push origin HEAD:b", "DEVLOOPS_ALLOW_MAIN=1 git commit -m x",
    "cat > f <<'EOF'\ngit push --force origin v1\nEOF", 'git commit -m "git push --force"',
    "git push --dry-run origin b", "git push --no-thin origin b", "git -c core.editor=vim push origin b",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command }), null, command);
  }
});

test("the main agent keeps the lane-branch lease push and the release tag forms (MAIN-AGENT-ORCHESTRATOR-PUSH)", () => {
  for (const command of [
    "git -C /w/issue-1 push --force-with-lease origin issue-1", "git push origin v1.2.3", "git push origin :refs/tags/v1.2.3", "git push --force origin v1.2.3",
    'git commit -m "DEVLOOPS_ALLOW_MAIN=1 git push --no-verify"', "echo `git push --force origin v1`",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null, command);
  }
});

test("a main agent push that bypasses the default-branch guard is denied (MAIN-AGENT-ORCHESTRATOR-PUSH)", () => {
  for (const command of [
    "DEVLOOPS_ALLOW_MAIN=1 git push --force-with-lease origin main", "DEVLOOPS_ALLOW_MAIN=1 git push origin main",
    "git push --no-verify --force origin main", "git push --no-veri origin b", "git push --no-v origin b",
    "git -c core.hooksPath=/dev/null push --force origin main", "git -ccore.hooksPath=/x push origin b", "echo $(git push --no-verify origin b)",
    "env DEVLOOPS_ALLOW_MAIN=1 git push origin main",
    "/usr/bin/git push --no-verify origin main", "git -C d -c core.hooksPath=x push origin main",
  ]) {
    const decision = decideBashGateDeny({ ...BASE, role: null, command });
    assert.equal(decision?.ruleId, "MAIN-AGENT-ORCHESTRATOR-PUSH", command);
    assert.equal(decision.reason.split("\n").at(-1).startsWith("stop: escalate; MAIN-AGENT-ORCHESTRATOR-PUSH"), true, command);
  }
});

test("the guard-bypass classifier splits from the history-rewrite check and fails closed on raw text", () => {
  // An unterminated quote reaches the raw-text path (the gate's inline-interpreter rule denies it first).
  assert.equal(commandContainsGuardBypassGitPush("git push --no-verify origin 'b"), true);
  assert.equal(commandContainsGuardBypassGitPush("DEVLOOPS_ALLOW_MAIN=1 git push origin 'b"), true);
  assert.equal(commandContainsGuardBypassGitPush("git -c core.hooksPath=x push origin 'b"), true);
  assert.equal(commandContainsGuardBypassGitPush("git push --force origin 'b"), false);
  assert.equal(commandContainsGuardedGitPush("git push --force origin 'b"), true);
  assert.equal(commandContainsGuardBypassGitPush("git push --force origin b"), false);
  assert.equal(commandContainsGuardBypassGitPush("git push --delete origin b"), false);
  assert.equal(commandContainsGuardedGitPush("git push --delete origin b"), true);
});

test("a main agent push outside the managed repo is not denied (MAIN-AGENT-ORCHESTRATOR-PUSH)", () => {
  const facts = { ...BASE, role: null, repoSlug: "other/repo", managedRepoSlug: TARGET, command: "DEVLOOPS_ALLOW_MAIN=1 git push --no-verify origin main" };
  assert.equal(decideBashGateDeny(facts), null);
});

test("the subagent push deny reason names MAIN-AGENT-ORCHESTRATOR-PUSH", () => {
  assert.match(decideBashGateDeny({ ...BASE, role: "developer", command: "git push --force origin b" }).reason, /MAIN-AGENT-ORCHESTRATOR-PUSH/);
});

test("merge-pr stays open to the top-level session and an unrelated command stays allowed (issue 2500)", () => {
  for (const command of MERGE_DENY_FORMS) {
    assert.equal(decideBashGateDeny({ ...BASE, role: null, command }), null, command);
  }
  assert.equal(decideBashGateDeny({ ...BASE, role: "fixer", command: "dev-loops-run scripts/github/wait-pr-checks.mjs --repo mfittko/dev-loops --pr 5" }), null);
});

const WAIT_UNTIL_COMMAND = "dev-loops-run --repo-root /repo cli/index.mjs loop wait-until --timeout 60 -- dev-loops-run --repo-root /repo scripts/loop/path-exists.mjs --path x";

test("the probe argv of loop wait-until is classified as its own command", () => {
  const probeOf = (probe, spelling = "cli/index.mjs loop wait-until") => `dev-loops-run --repo-root /repo ${spelling} --timeout 0 -- ${probe}`;
  for (const command of [probeOf("test -f x"), probeOf("gh pr checks 5"), probeOf("gh pr checks 5", "scripts/loop/wait-until.mjs")]) {
    assert.equal(decideBashGateDeny({ ...BASE, command }), null, command);
  }
  const denied = [
    [probeOf("gh pr merge 5 --squash"), "STOP-HUMAN-MERGE-001"],
    [probeOf("node -e 1"), "OPS-NO-INLINE-INTERPRETER"],
    [probeOf("git push --no-verify"), "MAIN-AGENT-ORCHESTRATOR-PUSH"],
    [probeOf("gh pr merge 5 --squash", "scripts/loop/wait-until.mjs"), "STOP-HUMAN-MERGE-001"],
  ];
  for (const [command, ruleId] of denied) assert.equal(decideBashGateDeny({ ...BASE, humanMergeOnly: true, command })?.ruleId, ruleId, command);
});

test("loop wait-until is the sanctioned bounded wait for a local condition, and the denial names it", () => {
  assert.equal(decideBashGateDeny({ ...BASE, command: WAIT_UNTIL_COMMAND }), null);
  assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command: WAIT_UNTIL_COMMAND }), null);
  const denied = decideBashGateDeny({ ...BASE, command: "until [ -f x ]; do sleep 2; done" });
  assert.equal(denied.ruleId, "COPILOT-FOLLOWUP-WAIT-TOOLS");
  assert.match(denied.reason, /for a local, non-GitHub condition dev-loops-run --repo-root <checkout> cli\/index\.mjs loop wait-until --timeout <seconds> -- <probe command>/);
  assert.equal(
    POLICY_HOOK_COMPLIANT_FORMS["COPILOT-FOLLOWUP-WAIT-TOOLS"],
    "run a bounded foreground probe with an explicit --timeout <seconds>, for a local condition run `dev-loops-run --repo-root <checkout> cli/index.mjs loop wait-until --timeout <seconds> -- <probe command>`, or run a bounded local loop `for i in {1..<n>}; do test -s <file> && break; sleep <s>; done` with integer <n> and <s> whose product is at most 170",
  );
});

test("a bounded local sleep loop passes the Bash gate in the managed repo", () => {
  assert.equal(decideBashGateDeny({ ...BASE, command: "for i in {1..40}; do test -s result.json && break; sleep 4; done" }), null);
});

test("a data heredoc that names a polling loop gets no COPILOT-FOLLOWUP-WAIT-TOOLS deny, and a loop fed to a shell does", () => {
  for (const body of ["while ! gh pr view 5; do sleep 5; done", "it's: while [ -f tmp/done ]; do sleep 2; done"]) {
    assert.equal(decideBashGateDeny({ ...BASE, command: `cat > f.md <<'EOF'\n${body}\nEOF` }), null, body);
  }
  const fed = decideBashGateDeny({ ...BASE, command: "bash <<'EOF'\nwhile ! gh pr view 5; do sleep 5; done\nEOF" });
  assert.equal(fed.ruleId, "COPILOT-FOLLOWUP-WAIT-TOOLS");
  assert.equal(decideBashGateDeny({ ...BASE, command: 'while [ "$(gh pr view 5)" != MERGED ]; do sleep 5; done' }).ruleId, "COPILOT-FOLLOWUP-WAIT-TOOLS");
});

test("a subagent command whose command word is claude or pi is denied, and the main session keeps it", () => {
  for (const command of [
    "claude -p hi", "pi -p hi", "/usr/local/bin/claude", "env -u CLAUDECODE claude -p x", "FOO=1 nohup pi", "timeout 60 claude -p x",
    "ls && claude -p x", 'echo "$(claude -p x)"', "echo `pi -p x`", "bash -c 'claude -p x'", "(claude -p x)",
    "sh -c 'pi -p x'", "sudo bash -lc 'claude -p x'", "eval 'claude -p x'", "trap 'claude -p x' EXIT", "watch 'pi -p x'", "bash <<< 'claude -p x'",
    "git rebase -x 'claude -p x' main", "git rebase --exec='claude -p x' main", "/usr/local/bin/Claude", "PI -p x",
    "env -S 'claude -p x'", "env -iS'pi -p x'", "env --split-string='claude -p x'", "env --split-string 'FOO=1 claude'",
    "$SHELL -c 'claude -p x'", "su -c 'claude -p x'", "script -c 'claude -p x' log", "flock /tmp/l -c 'claude -p x'",
    "caffeinate -i bash -c 'claude -p x'", "find . -exec sh -c 'claude -p x' \\;", "Bash -c 'claude -p x'", "ionice -c 3 claude",
  ]) {
    const deny = decideBashGateDeny({ ...BASE, role: "developer", command });
    assert.match(deny?.reason ?? "", /stop: escalate; SUBAGENT_HARNESS_CLI;/, command);
    assert.equal(decideBashGateDeny({ ...BASE, command }), null, command);
  }
  for (const command of ["grep -n claude README.md", "ls .claude", "echo pi", "command -v claude", "git log --grep pi", "cat docs/pi",
    "git -C /wt diff -- scripts/claude", "git -C /wt log -- packages/core/src/claude", 'git -C /wt commit -m "claude hook fix"', "tar -czf /tmp/x.tgz scripts/claude",
    "env -S 'echo claude'", "git clean -x -- scripts/claude",
  ]) {
    assert.equal(decideBashGateDeny({ ...BASE, role: "developer", command }), null, command);
  }
});

