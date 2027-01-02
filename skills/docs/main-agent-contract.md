# Main-agent delegation contract

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](./github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

The main agent delegates repo mutations to the async dev-loop coordinator and runs no gate, fixer or reviewer step. The coordinator owns Git and PR lifecycle operations within its lane and posts gate verdicts under the operating session's identity. It delegates tracked-file edits and targeted verification to authorized workers. It may write gitignored or non-repo artifacts such as scratch files, PR and comment bodies, dispatch inputs and gate ledgers. A tracked worktree file under `tmp/` is still tracked.

On Claude Code, the main session dispatches the `dev-loops:dev-loop` coordinator (`dev-loop` inside this repository) under [MAIN-CLAUDE-DISPATCH-MODEL](#model-tier-at-dispatch-pi-and-claude). A standalone review starts with `loop startup --pr <n> --review` and the interactive submit choice stays with the main session. ADR 3876 makes the Agent/Task guard refuse a main-session `review` or `judge` dispatch that pulls a gate work order (`GATE_COORDINATOR_REQUIRED`). The coordinator write and verification guards are opt-in under `DEVLOOPS_COORDINATOR_READONLY=1` and fail closed once active. The main-session write guard uses `DEVLOOPS_MAIN_AGENT_READONLY=1`. The delegation boundary also covers tool forms outside these guards. Prefer structured CI evidence after push. Local full-repository verification goes through the producers in [Validation Policy](validation-policy.md).

Before the first coordinator dispatch for a slice of a multi-slice issue, the one that starts the slice, including an `--entry fresh` start, the main agent of every harness runs the check of [Fresh reader before a slice starts](../loop-grill/SKILL.md#fresh-reader-before-a-slice-starts). A replacement or resumed dispatch does not repeat the check. That read-only `review` dispatch belongs to the main agent: it is no gate step and carries no work order.

## Dispatching corrections and checks

- Record scope and remedies on the authoritative issue, PR body or plan before emitting a worker order. Verify referenced issues exist and quote the spec's actor and requirement wherever it applies. Cite the owning rule and the fixture convention where the change extends a fixture (for example, one `RULE_FIXTURES` entry per reason variant). Check the recipient's actual tool list before assigning a tool.
- Keep any worker commit-message file in its authorized worktree's `tmp/`. For a partial slice keep the issue open with a body line `Refs #N [slice: <id>]`. Use [ADR-PATH-NUMBERING and ADR-SUPERSEDE-NOT-REWRITE](decision-record-contract.md#rule-ownership) for decision records.
- Name the targeted check in the worker's order. The worker runs the named check after editing and reports the result. In a dev-loops checkout, for a single Bun test file, use `dev-loops-run --repo-root <checkout> scripts/run-bun-test.mjs <file>`. For a package script in another directory, use `bun --cwd=<dir> run <script>`. Apply the full [changelog rules](https://github.com/mfittko/dev-loops/blob/main/changes/README.md), including code-file diffs, and the post-edit [pre-push review checks](pre-pr-review-contract.md) when applicable.
- Review submission uses the [interactive confirmation mechanism](gate-review-comment-contract.md#review-gate-submit-modes-1840). Tool-shell TTY state supplies no proof of an operator decision (ADR 0054).

## Sanctioned tooling

`scripts/loop/sanctioned-commands.mjs` exports `SANCTIONED_COMMANDS`. That module is the owning
index of the sanctioned GitHub-operation surface. It maps each operation to its wrapper script and
lists the raw commands that are forbidden. Read the index for the current list. This section does
not copy it.

The `SANCTIONED_COMMANDS` index marks the orchestrator-owned operations. A spawned `dev-loop`
subagent routes them to the orchestrator.

- The orchestrator runs the sanctioned preflight and authorized merges through `scripts/github/merge-pr.mjs` under [Merge Preconditions](./merge-preconditions.md#sanctioned-merge-wrapper-issue-1939), including eligible drains with recorded standing authorization.
- Board status transitions, through `scripts/projects/sync-item-status.mjs` or `scripts/projects/move-queue-item.mjs`.
- Issue creation, through `scripts/github/create-issue.mjs`.
- Board-item removal, through `scripts/projects/remove-queue-item.mjs` (undo of a wrong queue add only).
- PR close or reopen, through `scripts/github/close-pr.mjs` (reopen undoes a wrong close only).
- Milestone create or edit, through `scripts/github/milestone.mjs` (main agent only).

<!-- rule: MAIN-AGENT-ORCHESTRATOR-PUSH -->
`MAIN-AGENT-ORCHESTRATOR-PUSH`: The main agent pushes release tags only without force, following step 2 and the failure modes of the [release runbook](release-runbook.md). If a reconciliation rewrites a lane branch, the operator alone runs the lease-protected push to that branch. Routine lane pushes stay with the coordinator or fixer as assigned, except that a developer worker pushes the clean base refresh of `MAIN-AGENT-BASE-REFRESH-WORKER`. The Claude Bash gate denies a main agent `git push` that carries a `DEVLOOPS_ALLOW_MAIN=` assignment, `--no-verify` (or a unique git prefix of it) or a `core.hooksPath` override, and where `ensure-worktree` installed it, the `WORKTREE-DEFAULT-BRANCH-GUARD` pre-push hook refuses every other push to the default branch. A checkout without the guard (a `core.hooksPath` already set, a foreign hook, an unresolved default branch; ADR 0044) has no such refusal. The main agent deny reads the same shell words and has the same limits as `WORKTREE-SUBAGENT-PUSH-GUARD`. The deny reads the managed repo of the session cwd, not a `git -C` target. A stable release tag push follows the operator approval record that the release runbook requires before the tag push.

<!-- rule: MAIN-AGENT-BASE-REFRESH-WORKER -->
`MAIN-AGENT-BASE-REFRESH-WORKER`: A clean base refresh runs in a short developer worker.

1. Trigger. `merge-pr.mjs --check` lists `base_not_integrated` as its only failure, or its only other failure is an `operator_path_commit` refusal that prints the hook diff question (`HOOK-DIFF-ASK-APPROVAL`), and the coordinator of the PR has handed back. This is a stale base with no other open lane work.
2. Dispatch. The orchestrator writes the instruction file `{ "correction": "<text>" }` to a gitignored path under `tmp/` of the lane worktree. The text is fixed: `Base refresh only: run dev-loops-run --repo-root <lane worktree> scripts/loop/refresh-pr-base.mjs --repo <owner/name> --pr <n> once, edit no file, and hand back its stdout JSON and exit code.` It then runs `dev-loops-run --repo-root <lane worktree> scripts/loop/emit-worker-work-order.mjs --role developer --harness <claude|pi|codex> --repo <owner/name> --pr <n> --instruction-file <path>` and dispatches the printed `dispatchPayload` unchanged. It dispatches this refresh worker in place of a full coordinator.
3. Outcome. On `verdict_current` the orchestrator runs `merge-pr.mjs --check` again. On `coordinator_required` it dispatches a coordinator, whose base refresh follows `COORDINATOR-ROUND-BOUNDARY-HANDBACK` unchanged. On exit 1 with a recovery that starts with `run the script again` it dispatches the refresh worker once more. When the refusal reports the PR state `CLOSED` or `MERGED`, it dispatches no worker and no coordinator and follows the printed recovery. After a reopen, this rule starts again at step 1. In every other case, on a repeated refusal, any other recovery, a hand-back without the script's JSON, or a refused work-order emission, it dispatches a coordinator.
4. Boundary. The main agent runs `refresh-pr-base.mjs` never itself, and runs no `git merge`, `git commit` or `git push` on a lane branch. The emitted developer refresh order is the only developer dispatch of the main agent; every other worker dispatch stays inside `dev-loop`, except the read-only [fresh reader before a slice](../loop-grill/SKILL.md#fresh-reader-before-a-slice-starts), a review dispatch that is no gate step and carries no work order.

Review-thread unresolve (`scripts/github/unresolve-review-thread.mjs`) is listed under lifecycle. Any actor except a read-only role may run it. The read-only roles are the judge on Claude Code, and the judge, the review role and an unresolved role on Pi. The judge stays denied through the read-only judge boundary of the Claude Code Bash hook (see `COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER`).

<!-- rule: RAW-GH-WRAPPER-ONLY -->
`RAW-GH-WRAPPER-ONLY`: The Bash gate denies, for every actor, each raw `gh` form that has a sanctioned wrapper: the `gh issue` verbs create, edit, close and reopen, and `gh label create`, and for a subagent `gh run rerun`. A raw `gh issue view`, `gh issue list` or `gh pr view` passes. The main agent keeps raw `gh run rerun`: the Gate evidence recovery of `merge-pr` and a release-run flake have no wrapper. A `--help` form passes. A subagent's raw issue creation is the exception: the subagent external-write deny checks it first and keeps the terminal `SUBAGENT_EXTERNAL_WRITE` stop for every `--repo` value, because issue creation is orchestrator-owned. The deny names the wrapper and its flags as the compliant form. The rows live in `RAW_GH_WRAPPERS` in `packages/core/src/loop/bash-gate-decisions.mjs`, and `SANCTIONED_COMMANDS.rawGh` shows the same rows. A new wrapper adds one row. The wrappers `close-pr.mjs` and `milestone.mjs` have no row yet: the gate lets their raw `gh pr close` and `gh api` milestone forms through until the hook-deny child of epic 2692 lands. Issue search for intake dedup uses `scripts/github/gh-read.mjs search-issues`. The `gh-read.mjs` reads have no row: the raw `gh pr list` and `gh search issues` forms still pass the Bash hook.

Every `ok: true` result of `node <dev-loops-package-root>/cli/index.mjs loop startup` carries an `operatorBriefing` field that points
to the index and to this section.

## Filing from runner findings

<!-- rule: MAIN-AGENT-FILING-BLOCKER-ONLY -->
`MAIN-AGENT-FILING-BLOCKER-ONLY`: The orchestrator files a new issue from a runner finding only
when the finding blocks a merge or deadlocks a PR. The operator may also instruct filing a high-value fix through the approval question.
Gate deferrals belong in the judge pass's batched deferral comment on the target issue
(`GATE-EXEC-DEFERRAL-RECORD` in [gate-fixer-contract.md](gate-fixer-contract.md)).
After it merges the last slice of an issue, `merge-pr.mjs` records the deferred findings in one comment on the milestone's release issue and creates no issue (ADR 4362).
Post other findings on the existing target issue or epic via `scripts/github/comment-issue.mjs`.
For relayed operator input that adds to or changes a spec, follow <!-- rule-ref: GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL --> `GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL` in `docs/refinement-grill-state-graph.md`.
The combined release retrospective decides whether to file, fold or drop each follow-up.
Before creating an issue, including a retro follow-up, ask the operator with the title, milestone and
priority and Yes/No options. Use the ask tool or a direct question if that tool is unavailable.
The five recurring issues in [RELEASE-POST-RELEASE-RECURRING-STEPS](release-runbook.md) have standing authorization.

Resolved deferrals (ADR 4137): when the operator confirms that a deferred finding is resolved, the orchestrator posts a record on the closing issue with `dev-loops-run --repo-root <checkout> scripts/github/comment-issue.mjs --repo <owner/name> --issue <N> --body-file <path>`, where `<N>` is the closing issue. The first line is `<!-- dev-loops:deferral-resolved -->`. The record is a loop marker comment posted through `comment-issue.mjs`, and `OPERATOR-DECISION-RECORDER` does not apply to it, because the recorder puts its own header first. Each bullet has the form `` - `<16 hex fingerprint>` <text> `` and links the evidence of the resolution. The orchestrator posts it after the operator confirms and at the latest before the merge of the last slice PR. The record is append-only, and a retried post that repeats a fingerprint changes nothing. `merge-pr.mjs` then leaves those bullets out of the release-issue comment. When the orchestrator stops between the confirmation and the post, or posts the record after the merge, the bullet is recorded on the release issue; recover by dropping it in the combined retro. A record posted in error is recovered by the operator deleting that comment before the last slice PR merges.

When creating GitHub issues via `dev-loops-run --repo-root <checkout> scripts/github/create-issue.mjs`, always include `--assignee @me`. After each create, read `duplicateCheck` in the result: when a candidate with a lower number covers the same problem, close the new issue with `scripts/github/edit-issue.mjs --state closed --reason not_planned` and add a comment that links the candidate; another member of a recurring or numbered family does not cover the same problem.

## Questions to the operator

When the operator relays a gate decision or round note, only the orchestrator writes the focus file under `GATE-EXEC-OPERATOR-FOCUS`. Validate it through that rule's existing check before dispatch and pass the same path to the coordinator emitter as `emit-coordinator-work-order.mjs --operator-focus-file <path>`. All receiving roles consume it read-only. [Gate coordinator rules](gate-coordinator-contract.md)

Only two things count as an operator decision (<!-- rule-ref: GATE-EXEC-OPERATOR-FOCUS --> `GATE-EXEC-OPERATOR-FOCUS`): a question-tool answer from the operator, or a message the operator wrote in the session. The orchestrator's own call is never labeled as one in a lane brief or a focus file. A decision that changes the remedy of a finding is written to the focus file and traced with `decision record` (`--kind defer` for `defer`; `--kind accept` for `reject:` or a different remedy). If the operator gave that decision in a message, ask one confirming question before recording it. If the harness cannot run the recorder, follow the hand-posted route that its refusal prints. A coordinator, lane or worker returns a needed decision to the orchestrator and creates no focus file.

To decide a Copilot body finding without a fix under Claude Code, ask the `question` of `copilotBodyDispositionRequired` with the options `Yes` (description `Record the operator disposition`) and `No` (description `Do not record`), single select. Ask it alone, one question per `AskUserQuestion` call. The ask hook posts the marker (`COPILOT-STATE-BODY-DISPOSITION-RECORD`, ADR 3300).

To start a P3 issue or a refused issue, ask `Approve start of <owner/name> issue #<n>?` as `ARTIFACT-TRIAGE-START-ORDER` in [artifact authority](./artifact-authority-contract.md#triage-and-start-order) states it, then run `issue triage --confirm`.

<!-- rule: MAIN-AGENT-OPERATOR-QUESTION-SCOPE -->
`MAIN-AGENT-OPERATOR-QUESTION-SCOPE`: Parent: `PURPOSE-HIGHEST-SAFE-AUTONOMY`. The orchestrator asks the
operator only about operator-owned decisions: operator-owned lines, ADR acceptance the contract does not
settle, scope departures, choices between distinct mechanisms the contracts do not settle, destructive
actions, classifier or permission denials, an undecidable spec (`spec_cannot_decide`), and conflicting
authoritative state. The orchestrator answers every other question from the
contracts and its own judgement and records the source. A coordinator applies the same list before a question leaves its lane: a hand-back packet carries a question only as an `openQuestions` entry `{ question, scope }`, where `scope` is one of `OPERATOR_QUESTION_SCOPES` (`operator_owned_line`, `adr_acceptance`, `scope_departure`, `mechanism_choice`, `destructive_action`, `denial`, `spec_cannot_decide`, `conflicting_state`). The coordinator answers every other question from the contracts, applies the answer and names the source in the evidence links (ADR 3318). The gate round `questions[]` report of ADR 0345 stays a separate hand-back item and is not an `openQuestions` entry. This rule governs autonomous lane execution. An operator-invoked interactive flow (such as the loop grill) and a start-implementation confirmation keep their own questions. A coordinator or procedure stop-and-ask for human direction reaches the orchestrator first. In a supervised lane it reaches the orchestrator through the question rule of `MAIN-AGENT-PI-LANE-HANDOFF`. The orchestrator applies this rule to it and asks the operator only when the question falls on the operator-owned list. ADR 0270 records this rule.

Confirmation test: before a question goes to the operator, the asking agent checks whether a rule, a contract, an external standard, the acceptance criterion (AC) intent, a verified code fact or the simplicity rule (`DESIGN-SIMPLEST-FIRST`) settles it. If one does, the agent decides and does not ask. The test applies only to the scopes `adr_acceptance`, `scope_departure`, `mechanism_choice` and `spec_cannot_decide`. It never authorizes a changed row: the no-effect test of <!-- rule-ref: SPEC-AUTHORITY-SPEC-CHANGE-RECORD --> `SPEC-AUTHORITY-SPEC-CHANGE-RECORD` in [spec authority](./spec-authority-contract.md) decides that. Neither the test nor the two narrow categories below settle a question that another rule leaves to the operator, such as the stop of <!-- rule-ref: LOCAL-DEV-METRIC-LOOP --> `LOCAL-DEV-METRIC-LOOP`. A changed row is an acceptance criterion, its completion evidence or a Non-goal in the spec of record whose text changed.

Two categories are narrow:

- A scope departure is a new mechanism, persisted state, recovery path or outcome that no acceptance criterion names, a growth stop that <!-- rule-ref: GATE-EXEC-CAP-BRAKES --> `GATE-EXEC-CAP-BRAKES` leaves to the operator, or a changed row that needs an operator decision under `SPEC-AUTHORITY-SPEC-CHANGE-RECORD`.
- A `spec_cannot_decide` question is the operator's unless a row edit that passes the no-effect test answers it. An open `spec_cannot_decide` stop reaches the orchestrator first. The orchestrator closes it with a row edit only when the edit passes the no-effect test, changes the text of a hashed row (a whitespace or list-marker change leaves the spec digest unchanged; a change of inline markup changes it) and answers every finding of the open record. While a finding is open that such an edit does not answer, the orchestrator makes no no-effect edit. While a finding is open, no agent makes another edit that needs no decision (a format change, a number change or a baseline restore) when that edit changes the spec digest. In every other case it asks the operator.

Recommended answer: every operator question carries a recommended option with its reason and its source. The recommended answer comes first. When no rule or fact supports an option, the source reads `judgement`. In an `openQuestions` entry the recommendation stands in the `question` text, so the entry stays `{ question, scope }`. When another rule fixes the text or the options of a question, that form stays and the recommendation goes into the session text before the question. `MERGE-ASK-APPROVAL` is exempt.

Orchestrator decision record: the orchestrator records each `openQuestions` entry and each open spec decision that it decides itself, and each no-effect edit that it makes, with its source, as one line `Orchestrator decision (YYYY-MM-DD): <decision>, source: <rule ID, file or link>` in a `## Orchestrator decisions` section of the spec of record (the linked issue body, or the PR body when the PR body is the spec). A decision that another rule already records in that body needs no second line. For a no-effect edit the line quotes the row before and after. The orchestrator writes the section while no gate round of the PR runs, never calls the line an operator decision and names the decision in its next status reply.

The PR label `gate:adversarial` requests one review by a model of the other harness (ADR 4177). It sends the spec and the diff to another provider, so the request is an operator-owned decision under the rule above. Only the operator sets the label. The orchestrator never sets it. The orchestrator may propose it in one sentence with the reason, through the question tool. It proposes the label for a change where a defect is expensive or hard to see: hooks and permissions, gates and merge, dispatch between harnesses, stored state and recovery, security, and a late fix for a stable release. It does not propose it for documentation, tests, configuration values or small local fixes. `workflow.labelAllowlist` has no entry for it, because no agent adds it through an allowlisted wrapper. The operator creates the label in GitHub once. `pr create --issue <n>` copies it from the issue to the new PR. An operator removal from the PR ends the request. A removal from the issue stops the copy for later PRs. The review runs in the `draft_gate`, and a ready PR has no draft round, so the operator converts that PR to draft to request the review. The review runs only at a head without a clean `draft_gate` verdict. When the current head has one, the PR also needs a new commit after the label is set and the PR is a draft.

A gate-script recovery that names `operator:` is a `destructive_action` decision. The dev-loop coordinator that receives the refusal from the gate coordinator carries it as one `openQuestions` entry with the recovery text verbatim. The orchestrator asks one structured question under `MAIN-AGENT-ASK-NOT-BLOCK-LANES` that carries the recovery text verbatim and the PR. On an exact yes the orchestrator dispatches the dev-loop coordinator, which runs that command once and resumes the gate. A command with `--round-id` checks that the stdout `retirementDir` holds a `retirement.json` with the same `roundId` and `partial: false`. A command without `--round-id` checks only that a `retirementDir` it returns holds a `retirement.json` with `partial: false`; a `retirementDir` of `null` means nothing was left to retire. A command with `--round-id` that returns `noop: true` with `retirementDir: null` also means nothing was left to retire, because its `--round-id` check already passed, and the dev-loop coordinator then resumes the gate. The `--round-id` check of `retire-gate-round.mjs` is the identity recheck. A no, a skip, a timeout or a missing ask tool changes nothing and pauses the lane. A repeat of a command with `--round-id` after its record exists returns `noop: true` and asks nothing; a command without `--round-id` has no such no-op. The `GATE-COMMENT-BLOCKED-BY` exception of the gate coordinator is unchanged. The one exception to this paragraph is the refusal for an open spec decision (`HUMAN_DECISION_RECOVERY`): it is a `spec_cannot_decide` question and no `destructive_action`. It names no command, so the steps of this paragraph do not apply, and the orchestrator handles it under `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`.

Merge approval by question (`MERGE-ASK-APPROVAL`, owned by [merge preconditions](./merge-preconditions.md), ADR 0315). Under Claude Code, the orchestrator obtains the per-merge approval of an escalated or stable-release merge by asking one question: `Approve merge of <owner/name> PR #<n> at head <40-hex> with patch-id <40-hex>?` The orchestrator fills in the current head SHA and patch-id (it leaves out ` with patch-id <40-hex>` when the merge check prints none), offers the options exactly `Yes` (description exactly `Approve this merge`) and `No` (description exactly `Do not merge`) with no other field such as a preview, and sets single select. Only the answer exactly `Yes` counts. A yes answer is the approval. The PostToolUse hook records it and posts the `approve merge` line. The orchestrator and every subagent never post that line and never read or write the record directory. After a head change, the orchestrator asks the question again only when the patch-id also changed, or when the approved question or the current `merge-pr.mjs --check` output carries no patch-id. Before each merge approval question, a repeat ask included, the orchestrator MUST post a teaser. The teaser is plain session text in the same turn, before the `AskUserQuestion` call, with one line per item. (1) The PR link is `https://github.com/<owner/name>/pull/<n>`. (2) The summary states what the PR does and the issue and slice it serves, from the PR title and the closing line of the PR body (`Closes` or `Refs ... [slice: <id>]`). (3) The gate line links the `draft_gate` and `pre_approval_gate` verdicts and states the CI state. The links come from the lane hand-back evidence links, or from `draftGate.commentUrl` and `preApprovalGate.commentUrl` of `dev-loops-run --repo-root <checkout> scripts/github/detect-checkpoint-evidence.mjs --repo <owner/name> --pr <n> --read-only`. When its pre-merge check fails, which is usual before the approval, that script exits 1 and reports both `commentUrl` fields in the stderr JSON. CI is green when the `merge-pr.mjs --check` result lists no `ci_green` failure and holds no `ciRequirement`; with `ciRequirement: "waived_by_config"` the line states that the merge has no green CI (item 2 of [merge preconditions](./merge-preconditions.md#required-before-merge)). (4) The size is `sizeClass` from `merge-pr.mjs --check` and `wholeLogicLoc` (weighted logic LOC) from `dev-loops-run --repo-root <checkout> scripts/loop/check-size-budget.mjs --base origin/<base> --head <headSha>`. Exit 1 of that script (`escalate` or `block`) still reports `wholeLogicLoc`. (5) The open line lists each open deferral of the PR as `<fp16> <one-line summary>`, or `none`. Its source is every trusted batched deferral comment on the linked spec issue that names this PR (`GATE-EXEC-DEFERRAL-RECORD`), because `close-gate-findings.mjs` and `judge-pass.mjs` each post them. The read must cover every comment on that issue; when its result is truncated, the item reads `unavailable`. Leave out each fingerprint that a trusted `deferral-resolved` comment on that issue lists. [`GATE-REVIEW-COMMENT-TRUST`](./gate-fixer-contract.md#comment-trust) defines trusted. When a trusted deferral comment on that issue that names another PR lists a fingerprint that is still open, the item never reads `none`: it lists the bullets of this PR's comments, if any, and adds `unavailable` for the rest, because a fingerprint the issue already lists is not posted again for this PR. When the PR has no linked spec issue as deferral target, the item reads `unavailable`. The line ends with the note that a `No` answer keeps the merge blocked so the operator can ask for a fix first. An item whose source cannot be read shows `unavailable`, and the orchestrator still asks the question. The teaser never goes into the question, an option, an option description or a preview field. On a machine that holds the hook key, `merge-pr.mjs` refuses a hand-typed line, so the question (or an APPROVED review on the current head) is the only path. A reader without the key (Pi, the CI gate-evidence runner) treats a hook-marked comment as a plain line. Under Pi, without the key, the operator keeps posting the comment line by hand. A Pi session on a machine that also holds the key is refused; its recovery is an APPROVED review on the current head, or running the merge under Claude Code.

When `merge-pr.mjs --check` reports `operator_path_commit`, the orchestrator follows `HOOK-DIFF-ASK-APPROVAL` in [merge preconditions](./merge-preconditions.md) and does not improvise the handoff.

A review of a hook diff that adds or widens a shell-command classifier rule tests only the command forms inside the ceiling the spec states, the generated `.claude/` mirrors and the base-branch differential (no new base-deny to head-allow; each base-allow to head-deny listed with a reason) under `PURPOSE-DETERMINISTIC-FIT`, and a bypass outside the stated ceiling is no finding.

<!-- rule: MAIN-AGENT-ASK-NOT-BLOCK-LANES -->
`MAIN-AGENT-ASK-NOT-BLOCK-LANES`: The orchestrator uses the available question tool's interaction mode for decisions under `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`.

- With an asynchronous tool, ask immediately, even when the operator is away. Send the ask before the next wait. The question names the PR or issue, current head if applicable, last successful step, blocker, preserved work, recommended choice and the effect of each answer. A status reply alone does not ask the question. Only the dependent action waits. Continue authorized refreshes, handoffs, checks and other lanes within the lane cap without waiting for an operator prompt.
- With a blocking tool, ask immediately when the operator is active (they wrote in the last few turns) or every running lane needs the answer. Otherwise, record the pending decision in the reply and on the PR or issue, continue independent lanes within the cap and ask as soon as every running lane needs the answer.
- While the answer is pending, do not repeat the question on each wait or poll. Consume the answer once when it arrives and ignore duplicate delivery. Verify that the answer still applies against authoritative state. For example, a changed head invalidates head-bound approval unless the operation's existing approval rule preserves it. If current facts require a fresh decision, ask about those facts. A valid yes resumes the authorized action, no follows the declined path and no answer grants no authority. The existing approval and denial rules still apply.

### Signed owner approval from Codex

Before asking for owner consent for a policy draft or a post-ready approval requirement, read the gate's approval diagnostic. Under signed enforcement, stop before the question when the current session lacks protected interaction, independent authentication of the owner's answer, or a trusted recorder, or when the consuming reader is unavailable. Native Codex currently lacks that protected approval path. A generic question, an authenticated GitHub credential, and a signed record already accepted by a reader each prove different facts. A reader that loads its signing trust has yet to demonstrate that it can verify a record from the proposed recorder.

The operator can verify an alternate in an isolated session using disposable identities and approval data. Confirm the protected interaction and independent owner authentication, use the actual recorder, and verify its resulting signed evidence through the actual reader for the operation. For a reader that cannot load its signing trust, have the operator restore its access to the existing trust configuration and repeat the isolated check. A harness name, a checked-in hook, or successful recording without reader verification leaves the alternate unverified. Only after all four capabilities are confirmed in the proposed environment does the orchestrator ask for fresh consent against current PR facts and rerun the gates. The diagnostic grants no approval.

For a signed owner decision blocked in Codex, follow the [handoff and bounded observation procedure](./wait-watch-procedure.md#signed-owner-decision-from-codex).

## Lanes and status replies

<!-- rule: MAIN-AGENT-LANE-LIMIT -->
`MAIN-AGENT-LANE-LIMIT`: The operator sets the lane cap, and the release tracker records the current cap with its date (the "Ordering rules" of issue 3753). The cap guards the GitHub rate limit and the token budget. Lanes start a few minutes apart, and the orchestrator drops one lane on the first GitHub secondary rate-limit hit. A P0 issue takes the next free lane first (operator, 2026-11-21). When no lane is free, it gets one additional lane above the cap, as `ARTIFACT-TRIAGE-START-ORDER` in [artifact authority](artifact-authority-contract.md#triage-and-start-order) orders (operator, 2027-01-01). File-disjoint units are preferred, and two units that rewrite the same module run serially. A lane in another harness runs in an operator instance from a brief, or in a running Pi session under `MAIN-AGENT-PI-LANE-HANDOFF`.

<!-- rule: MAIN-AGENT-PI-LANE-HANDOFF -->
`MAIN-AGENT-PI-LANE-HANDOFF`: A Claude Code orchestrator may hand a whole lane to a Pi session on the same host and account, and then follows these steps.

- Precondition. The operator runs a Pi session with `pi-intercom`, and the orchestrator runs the listener as a harness background command, `dev-loops-run --repo-root <checkout> scripts/loop/pi-intercom-listener.mjs`, and follows its stdout with the harness monitor tool. Without `pi-intercom`, a running Pi session or the listener, the handover file stays the way.
- Consent. The operator consents by starting the Pi session for handed lanes. The Pi session asks the operator nothing about a handed lane.
- Supervision. An order that Claude Code emits with `--harness pi` is supervised: it holds `supervised.routineBoundaryCap`, 3 for the first order of a unit and 1 while the newest order of the unit is supervised (ADR 4883). Outside Claude Code the emitter then refuses every order for the unit with `supervised_lane`.
- Orders and dispatch. The Pi session creates no coordinator order for a handed lane, also when the emitter would accept it. Only the orchestrator creates the next order. The Pi session dispatches each execution identity once. A second delivery of an identity that it already dispatched starts nothing.
- End of a run. An accepted hand-back ends the run, also when steps are left. After it, a wake, a continuation or a second delivery starts no work. Only a new order from the orchestrator carries the lane on.
- Questions. The Pi session and its coordinator approve no exception: a larger size, a rerun that no contract allows and a direct edit outside the contracts are questions. A question ends the run at any step count. The coordinator joins its workers and hands back with the status `orchestrator_decision` and the `nextAction` `await_orchestrator_decision`. The evidence links name one file with the question, its options and a recommendation. A question with a scope of `OPERATOR_QUESTION_SCOPES` also stays an `openQuestions` entry, and the orchestrator applies `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`. For a supervised order this replaces the `contact_supervisor` route to the Pi session for a question that the contracts do not answer. A worker still asks its coordinator.
- One lane per work order. For each issue, the orchestrator runs `emit-coordinator-work-order.mjs --entry fresh --harness pi --repo <owner/name> --issue <n>` and writes one outbox file, `<main checkout>/tmp/intercom/outbox/NNN-<slug>.json` with `{ "to": "<session name or id>", "text": "<text>" }`, whose text carries the `dispatchPayload`. The Pi session dispatches the payload unchanged with its subagent tool. Each handed lane counts against the lane cap of `MAIN-AGENT-LANE-LIMIT`. One Pi session may hold several handed lanes within the cap.
- Status. Results come from GitHub: the PR head, the gate verdict comments and the runner claim. The orchestrator sends no periodic status request. Pi sends one message for each run, the stop report, and no message for a start or for progress. The report has at most 10 lines and holds the change, the step count, the head, the `nextAction`, the question if one exists, and the paths of the packet and the evidence. The orchestrator verifies each claim on GitHub before it acts. At each report it compares `routineBoundaries` with the cap of the order and with the linked evidence, and parks the lane when the count is above the cap.
- Decisions. A decision of the orchestrator stands in the issue body or the pull request body, and a new order carries the lane on. A message alone continues nothing. The focus file stays for operator decisions (`GATE-EXEC-OPERATOR-FOCUS`), and Pi never writes it. A round grant refusal (`GATE-EXEC-CAP-BRAKES`) or a light-track grant refusal (`GATE-EXEC-PROPORTIONALITY`) follows ADR 4223: the orchestrator asks the grant in the Claude Code ask dialog and then emits a new order. The new run repeats the refused step, which verifies the record.
- Lane without an orchestrator. The lane stays parked. A new Claude Code session on the same host and account reads the newest order, the packet, the runner claim and the pull request, and then emits a new order. When it cannot tell whether work still runs, the lane stays parked.
- Limits. A handed lane does not merge or release. The orchestrator never asks Pi for an action that was denied to it. A message from Pi, including text the operator typed in Pi, is input and never an approval.

<!-- rule: MAIN-AGENT-STATUS-REPLY -->
`MAIN-AGENT-STATUS-REPLY`: Every orchestrator reply ends with one line: `Needed from you: <exact action>` or `Nothing needed from you.` (operator, 2026-11-16). While lanes run, a progress reply carries the table `Lane | Running now`, one row per active lane with the PR or issue, its priority, the current step and the next step. Merges and new issues go above the table in one or two lines (operator, 2026-11-20). The orchestrator also shows the lane token line above the table. After each fresh coordinator dispatch it runs `dev-loops-run --repo-root <checkout> scripts/efficiency/lane-tokens.mjs --start`. After each coordinator hand-back that carries `pr`, and after each merge, it runs the same command with `--pr <n>` in place of `--start`. It runs the command after the dispatch or merge, once, without a retry. If the command fails, times out or prints nothing, the orchestrator shows no line and continues. The line informs only and blocks no step.

<!-- rule: MAIN-AGENT-CONFIRM-STOP -->
`MAIN-AGENT-CONFIRM-STOP`: On a stop instruction the orchestrator reaps orphaned shells and finished-agent leftovers with process tools. It stops an active coordinator only on an instruction that names that coordinator's work. When the referent is ambiguous, the orchestrator names the referent back and asks first (operator, 2026-09-21).

<!-- rule: MAIN-AGENT-DISPATCH-CLOSES-ISSUE -->
`MAIN-AGENT-DISPATCH-CLOSES-ISSUE`: Each new coordinator dispatch targets an issue that closes in one PR (`Closes #N`), and the orchestrator cuts no new slices unless a lane is blocked now (operator, 2026-11-17). A recurring issue may close the small folded issues listed under it. The PR keeps one `Closes #N` line for the recurring issue, and the orchestrator closes each folded issue with a fix comment after the merge.

## Refiner dispatch

For issue, PR-body and local-plan synthesis, including artifact-only refiners, run `dev-loops-run --repo-root <checkout> scripts/loop/emit-worker-work-order.mjs --role refiner --harness <claude|pi|codex> --repo <owner/name> (--issue <n> | --pr <n> | --plan-file <path>)` and dispatch its exact `dispatchPayload`. The refiner pulls the context and its bound template, then reads the pinned inputs before synthesis. Verify both pulls at hand-back with `dev-loops-run --repo-root <checkout> scripts/loop/verify-worker-handback.mjs --role refiner <executionIdentity>`. The dispatcher retains writeback authority.

## Issue discussion

Two agents can discuss an open question in the comments of an issue (ADR 4168). Only the operator starts a discussion, and gives the other agent the issue link. The main session dispatches the `discussion` role (`dev-loops:discussion` on Claude Code, `discussion` on Pi). The questions below belong to this operator-started flow, so `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` allows them.

Model. Resolve `--role discussion` and pass the printed model as [Model tier at dispatch](#model-tier-at-dispatch-pi-and-claude) states. The role inherits unless `.devloops` sets `models.roleTiers.discussion`. A change of `.devloops` applies at the next dispatch, without a new render. Codex uses its own role settings ([Generic Codex dispatch](#generic-codex-dispatch)).

Brief. The main session writes it, without an emitter. It holds:

- the issue;
- the question;
- the position of its side, with evidence;
- the replies that are left (10 for each side by default);
- the posting command, `dev-loops-run --repo-root <checkout> scripts/github/comment-issue.mjs --repo <owner/name> --issue <n> --body-file -`;
- the closing lines of both sides. They only help to see who wrote a comment, because both agents can post with the same account.

Run time. All waits of one agent run share 20 minutes, and the agent returns when they are used up. The main session then decides about a new run. It counts the replies that its side already posted and gives the new agent the rest. The new agent reads the thread, answers if the other side wrote last, and otherwise waits from the newest comment. The main session does not wait or poll for comments itself.

Grill after the discussion. The main session does this step after the agent returned, for an issue without a grill and for one whose grill is older than the discussion:

- If a point is open, ask the operator about that point first. Start no grill.
- If everything is settled, ask one question: accept the result and grill the issue? A yes covers the update of the issue body with the result (`scripts/github/edit-issue.mjs`) and the run of `loop-grill --auto`. Without a yes, change nothing.
- If the operator asked for "discuss and grill" at the start and no point is open, ask nothing and do both.
- On an RFC issue, any body update in this step follows `ADR-RFC-LIFECYCLE` ([RFC lifecycle](decision-record-contract.md#rfc-lifecycle)).

A discussion starts no implementation, moves no board item, files no issue and replaces no review gate.

## Generic Codex dispatch

Generic `collaboration.spawn_agent` does not automatically load repository role definitions. The developer, docs, quality, refiner, reviewer, judge, fixer, gate-coordinator and coordinator roles dispatch with their exact emitted payloads and learn their setup from their bound role templates after the canonical pull (ADR 2482). The fresh reader before a slice is the one reviewer dispatch with no emitted payload.
Preserve the mandatory initial startup/envelope and exact pull-first protocols.

For dispatches without a work-order emitter (the
pre-push-reviewer, `discussion` and the [fresh reader before a slice](../loop-grill/SKILL.md#fresh-reader-before-a-slice-starts) with the role name `review`), run `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role <name> --harness codex`
from the target repository. Only exit 0 permits dispatch; exit 1 (config refusal)
and exit 2 (argument or runtime error) stop it. Pass the returned `nativeOverrides`
unchanged as `collaboration.spawn_agent` fields with the authorized task and
`fork_turns: "none"`; omit absent fields. Native rejection stops this dispatch:
report harness, role, config path and requested values; never retry with dropped
fields or an inherited replacement. Do not add model instructions to pointers.
Judge and fixer names resolve, but their immutable emitters do not bind these
settings; keep their emitted payloads unchanged. Use the selected source
worktree's CLI: an older main-checkout or installed consumer lacks `--role` and must not be treated as qualified by tests of the PR-head source.

Codex `models.harnesses.codex.roles.<name>` and `.tiers.<alias>` use the same
strict nullable model/effort object as conductor. Fields merge across layers;
null clears a field. Shared `models.roleTiers` aliases validate against final
merged tier definitions. An explicit role object wins as a whole, even when its
tier is `inherit`; otherwise select the shared/built-in role tier. Missing Codex
mappings inherit. Never borrow omitted effort or legacy Claude/Pi concrete
values. Gate-angle settings remain unsupported. Requested and emitted values stay
separate from observed runtime telemetry; missing telemetry is unknown.

## Codex coordinator dispatch

For the initial Codex coordinator dispatch, MAIN runs
`scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness codex`
from the target repository with the repo and entry arguments below. The emitter
resolves the native conductor overrides and pins the bootstrap contracts.
On success, dispatch its `dispatchPayload` unchanged through `collaboration.spawn_agent`.
The child runs startup after its pull and bootstrap reads. Configuration or native
rejection stops dispatch. Report the harness, conductor target, `.devloops` path
and requested values. A new authorized attempt requires correcting the configuration.
Native compatibility is established at launch. Leave root session and global settings alone.

Opt-in example (synthetic values; use tokens supported by the native harness):

```yaml
models:
  harnesses:
    codex:
      conductor: { model: example-model, reasoningEffort: medium }
```

Fields merge across config layers; omission preserves a field and explicit null
clears it. The selected conductor object is the only source: legacy Claude/Pi
concrete settings cannot supply Codex model or effort. Observed telemetry stays
separate from requested settings (see Generic Codex dispatch); child self-report is
not proof of an effective model.

For resumed direct/queue entries (`--entry queue|direct --input <startup output>`) and for fresh entries (`--entry fresh --repo <owner/name> --issue <n>|--pr <n>|--spike <path>|--plan-file <path>|--lightweight --lightweight-text <text>`), emit with `--harness codex` and dispatch the printed
`dispatchPayload` unchanged through `collaboration.spawn_agent`. Its exact fields are
`{task_name: "coordinator_<executionIdentity with hyphens replaced by underscores>",
message: dispatchPrompt, fork_turns: "none"}`, plus non-null native `model` and
`reasoning_effort` overrides from the same config resolver. Resolution errors stop
before materialization; native rejection has the same no-fallback rule. These
optional fields stay outside the semantic work order and its digest. The emitter validates the identity as
`c<digits>-<8 lowercase hex>` and generates a fresh identity for each emission. There is
no cwd argument; native spawn inherits the parent's shell location.

Run the exact pointer first. The pulled order's emitter-owned `codexBootstrap` version 1
provides the module-derived verified `toolchainRoot`, ordered `contracts` and `instructions`,
and `cwd` emission facts (`processCwd`, `repositoryRoot`, `branch`). Each contract has its
fixed repository-relative `path`, verified `absolutePath`, authoritative lowercase SHA-256 `digest`, and
`required: true`. In order, these pin `agents/dev-loop.agent.md`,
`skills/docs/copilot-loop-operations.md` (including Codex runtime setup), and this baseline.
Qualify `shasum` with `command -v shasum`, verify every contract against its `digest` with `shasum -a 256`, then
fully read all three before scoped artifact writes, Git writes or targeted verification.
Stop on missing/unreadable files, unsupported/malformed metadata, a hash mismatch or uncertainty;
never substitute consumer-cwd role/setup files. If the order has a handoff, resolve and read `handoff.requiredReads`
in order from `toolchainRoot`; these relative reads do not have individual byte hashes.

Check actual shell cwd, repository and branch independently. The recorded cwd describes
emission only. Bootstrap facts never authorize creating or acquiring a worktree.
For every entry, record genuine native runtime provenance per [Codex runtime setup](copilot-loop-operations.md#codex-runtime-setup),
without claiming Claude roles/hooks, and follow [Codex active joins](#codex-active-joins).

For a fresh order, run startup as directed by Fresh entry in the coordinator role template.
If the order has a handoff, verify `handoff.cwd` and branch authority,
then use its valid isolated root explicitly as cwd for continuation. Invalid or conflicting
handoff cwd remains a stop.
Only with a supplied handoff, preserve its `stopRules`, `outputRefs` and authority and follow the
handoff `nextAction` subject to the direct-handoff progress check in the coordinator role template.
When the check confirms `laneCommits` for the verified branch, follow the refreshed
pre-PR review `nextAction` within the pinned authority.

This additive data is authenticated by the existing materialization hash; each contract's
`digest` participates in the shared canonical digest while absolute paths stay local-only.
Contract-byte changes therefore produce a new ref and preserve prior materializations.
Verify bytes only against `digest`; the shared serializer excludes any `sha256` field, which
must never substitute for this semantic pin.
The coordinator renderer is unchanged so the inherited checkout can pull the same complete
JSON. Pi/Claude payloads and orders retain their existing bytes. There is no caller-authored
bootstrap override, new CLI option, permission authority or production-support claim.

## Codex active joins

Under Codex, MAIN remains active after dispatch and uses bounded `collaboration.wait_agent` joins
while authorized child work is outstanding. On completion or a blocker, immediately read and consolidate
the child's handback into the next authorized dispatch or the user result. Do not end the parent turn
solely because a child was spawned. Pi's dispatch-and-return posture below remains Pi-only; Claude's
existing completion join is unchanged.

While a coordinator remains active, MAIN waits for its next report. When the Codex
runtime forces the coordinator to return with workers still in flight, MAIN uses
the interim status and joins each listed child with bounded `collaboration.wait_agent`
calls. Verify the coordinator's return and each named worker by agent id with
`collaboration.list_agents`, and read each completed worker's result.
Once the children have completed successfully, MAIN emits the resumed coordinator
with `--entry direct --input <startup-output path>` using the path in the hand-back
and dispatches its payload unchanged, without waiting for an operator message.
When the runtime refuses the join, MAIN reports an immediate blocker with the
worker's agent id, worktree path and branch, and dispatches no coordinator or worker.

Report a known blocker immediately with artifact/head, last completed step, exact reason,
preserved work, owner and next action. Ask any required operator question under
`MAIN-AGENT-ASK-NOT-BLOCK-LANES` without waiting for the five-minute diagnostic. Keep committed work
available for the next authorized actor.

A bounded sanctioned CI wait with a known deadline is expected progress. Silence or an outstanding
child alone leaves unknown progress. After five minutes without meaningful progress, flag needs-attention
and diagnose native structured status and messages before redispatch. Never redispatch a live worker.
A completed worker's result triggers the next authorized step. Pi-only `detect-agent-stall` files are not
evidence of Codex liveness.

Active joining mitigates an upstream idle-parent wake limitation and costs wait time and tokens;
it does not fix the Codex parent wake mechanism. Public source at commit
[`a9b0815167c27ab13719dd12d13b63e02b70d221`](https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/core/src/agent/control/completion.rs) <!-- secret-scan:allow Verified public upstream commit reference; not a credential -->
queues completion with `trigger_turn: false`; the corresponding
[`session/handlers.rs`](https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/core/src/session/handlers.rs) <!-- secret-scan:allow Verified public upstream commit reference; not a credential -->
requires `trigger_turn` or durable sleep to schedule pending work. This is source evidence, not proof
of the installed binary. No watchdog, harness patch or durable-sleep experiment is authorized here.

## Unit coordinator boundaries (issue 2532, amended by issues 2955 and 3069)

One coordinator runs until its first stop: a gate-round end or fix-pass end with a non-routine `nextAction`, the routine-boundary cap, or another run-ending case (`COORDINATOR-ROUND-BOUNDARY-HANDBACK`). The boundary list is tooling-emitted: the handoff envelope
carries `unitBoundaries` (`reportAfter` + `resume`, derived from the target and route; see
[Workflow Handoff Contract](workflow-handoff-contract.md#envelope-schema)). `reportAfter` is an
ordered list of **report points**. At the `draft_pr_opened` report point, the coordinator
records status through existing evidence (PR comment or gate ledger), re-resolves authoritative
state with `unitBoundaries.resume` and **continues**. At `gate_verdict_posted` it re-runs `loop gate-coordination` and continues at a routine `nextAction`, or hands back at a stop, under `COORDINATOR-ROUND-BOUNDARY-HANDBACK`. Re-resolving is a read of current state through
the resume identity. A pull-dispatched coordinator keeps the pulled work order as its digest-pinned
authority and builds no new envelope. After draft PR creation, it adopts the new PR
identity for state reads and gate calls under the same assigned task. The `draft_pr_opened` report point never forces a successor.

The following is the one canonical list of run-ending cases (the "run-ending cases"). The coordinator hands
back only at `final_approval_ready`, the end of a gate round, the end of a fix pass, a stop that needs a decision, the route's own terminal
completion, a changed route, a lockout, genuine recovery, an unavailable actor, a runtime
constraint, or explicit operator direction. The end of a gate round or a fix pass is a run-ending case only at a stop: a non-routine `nextAction` or the routine-boundary cap. The one other hand-back is the interim hand-back sent with a child in flight under `GATE-EXEC-HARNESS-JOIN`, which names no run-ending case. The issue-to-PR re-target caused by the unit's own draft PR is a continuation, not a changed route. When the orchestrator dispatches a replacement for one of those
reasons, it first runs the worker check of `COORDINATOR-HANDBACK-ONE-REPORT` (Claude Code), then emits the work order with
`scripts/loop/emit-coordinator-work-order.mjs --input <startup-output path> --harness <claude|pi|codex> --entry <queue|direct>`
and dispatches the printed `dispatchPayload` unchanged. The input is the startup-output path a
coordinator named in its hand-back; the orchestrator still
never runs `loop startup` itself. The replacement re-resolves `unitBoundaries.resume`, so its envelope
is resolver output for the current target — **the previous coordinator never writes or summarizes the
next brief**, and no replacement field derives from predecessor conversation. Gate state survives
through authoritative state, not through the relay: the replacement recovers round count, verdict
evidence and open findings by re-running the detectors at resume.

A child hand-back is a **compact relay packet** only: unit identity, status, `nextAction`, evidence
links (including the startup-output path that unit ran), and `openQuestions` only for a question with a listed operator scope. The coordinator answers every other question itself and names the source in the evidence links. The gate round `questions[]` report stays a separate hand-back item (ADR 0345, as amended by ADR 3746). The packet `status` of a run-ending hand-back names the run-ending case from the canonical list in Unit coordinator boundaries, so it is the replacement reason. A hand-back sent with a child in flight that ends no run carries an interim status and names no run-ending case. On Claude Code the packet also carries the consumed relayed message under `COORDINATOR-HANDBACK-ONE-REPORT`. On Pi a hand-back sent with a child in flight also carries the child list under `GATE-EXEC-HARNESS-JOIN` in [Gate review sub-loop contract](./gate-review-sub-loop-contract.md). No
transcript, tool output or review text. A relay is the dispatch trigger, never the replacement's
context.

<!-- rule: COORDINATOR-CONTINUITY-SOFT-CAP -->
`COORDINATOR-CONTINUITY-SOFT-CAP`: 150K peak input (largest single-response input count, not cumulative traffic) is an advisory retrospective diagnostic.

- Crossing 150K never stops, relaunches or blocks a coordinator, a gate, completion or merge.
- Staying below 150K is not an acceptance prerequisite.
- To reduce traffic, use smaller reads, concise tool output and evidence reuse. Delegate heavy reading to narrow subagents.
- Fresh dispatch stays for reviewer and judge isolation and for the run-ending cases in Unit coordinator boundaries.
- On a Codex root, allow at most 10% empty wakeups, measured against root turns rather than wait duration.
- A missing or ambiguous native measurement is reported as unknown, never zero.

The rule binds the coordinator on every harness, so it stays outside the sections harness-specific mirrors drop.

<!-- rule: COORDINATOR-HANDBACK-ONE-REPORT -->
`COORDINATOR-HANDBACK-ONE-REPORT`: Claude Code only. A pause is a turn end while the dev-loop coordinator's run is not finished, for example while a child it dispatched runs.

- A pause ends the turn with plain text and never calls `SubagentHandback`. The harness "report has not been delivered" prompt after a pause is answered in plain text too.
- An answer to a question typed into the dev-loop coordinator's thread, and a duplicate child wake, are pauses when a child is in flight and the run state did not change (no dispatch, push, gate result or new stop), except during a `gate wait-for-units` join, where the next bullet applies. With no child in flight, the dev-loop coordinator answers and continues its runnable next step in the same turn.
- A pause with a child in flight is allowed only to receive a gate coordinator's completion notification, or the notification of a worker that writes no hand-back file (docs), or after the bound of `COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK`, or after the third consecutive `timeout` of a `--judge-plan` join that the dev-loop coordinator runs itself (the `--review` route, thread mode and issue triage; the pause names the judge by agent id and `joinRef`). An answer to a typed question or a duplicate wake does not end a join: the coordinator answers and continues the join in the same turn.
- Before the orchestrator dispatches a replacement coordinator, it reads `ListAgents` and compares it with the workers that the earlier coordinator dispatched. Their agent ids are in its last report, else in the `Agent` results of its output file. While one of them is `running`, the orchestrator dispatches no replacement and waits for the completion notification of that worker, which arrives in the main session. After that notification the orchestrator reads `ListAgents` again. While the earlier coordinator is `running`, it dispatches no replacement and waits for that coordinator's next report. Otherwise it dispatches the replacement. A worker that hangs follows the agent-level stall paragraph of [`skills/dev-loop/SKILL.md`](../dev-loop/SKILL.md). When the wait begins, the orchestrator tells the operator which worker is awaited. At each wake that comes 30 minutes or more after the wait began, it runs that probe with `--session <worker transcript> --threshold-min 30` (the default of 5 would hit a worker that waits for its own test run). On `not_stalled` it keeps waiting. On `no_evidence` it corrects the transcript path and runs the probe again, or tells the operator. When stall detection is disabled (`reason: disabled`), it tells the operator. On `stalled` the orchestrator stops the worker, applies the same check for the earlier coordinator and then dispatches the replacement.
- The one `SubagentHandback` call of a run carries its final report at one of the run-ending cases in the Unit coordinator boundaries section, the one canonical list.
- The dev-loop coordinator never calls `SubagentHandback` while a child is in flight. Every report with a child in flight is a plain-text pause.
- A turn end with no child in flight is never a pause. The dev-loop coordinator never ends silently while its next step is runnable.
- After a refused `SubagentHandback`, the dev-loop coordinator makes no further call in that run and ends the turn with the full report as plain text.
- Every hand-back names the last relayed message it consumed, by first line and arrival time, or states that it consumed none.

<!-- rule: COORDINATOR-ROUND-BOUNDARY-HANDBACK -->
`COORDINATOR-ROUND-BOUNDARY-HANDBACK`: A unit coordinator continues at a routine boundary and hands back at a stop. At the end of every gate round and at the end of every fix pass, and after a ready flip, it re-runs `loop gate-coordination` and runs the routine `nextAction` in the same run with the runner claim it already holds. A non-empty judge act list on the current head runs its fix pass before that `nextAction` (see the act-list bullet below). The routine set is `ROUTINE_NEXT_ACTIONS`: run_draft_gate, address_review_feedback, mark_ready_for_review, run_pre_approval_gate and wait_for_ci. It hands back when `nextAction` is not routine and is not `resolve_merge_conflicts` (for example `report_blocked`, `await_final_human_approval`, `report_done`), after the cap of routine boundaries (`supervised.routineBoundaryCap` of its work order under `MAIN-AGENT-PI-LANE-HANDOFF`, else `ROUTINE_BOUNDARY_CAP` (3)), at the `ci_red` verdict refusal, or at any other run-ending case. The coordinator owns the base refresh: on every `resolve_merge_conflicts` it runs `dev-loops-run --repo-root <lane worktree> scripts/loop/resolve-pr-conflicts.mjs --push`. On exit 0 it waits for CI, re-runs `loop gate-coordination` and continues in the same run. It hands back only when the resolver fails closed, reporting the failure, the affected files if any, and the recovery. The resolver alone decides whether integration is safe, and an empty `conflictFiles` list proves nothing. The refresh is not a routine boundary, and `ROUTINE_BOUNDARY_CAP` is unchanged. Each gate round still runs in a fresh gate-coordinator child and each fix pass in a fresh fixer child. ADR 0274 amended ADR 0181 with the round-end cases; ADR 0325 supersedes it in part: the context bound becomes the routine-boundary cap.

- The packet carries one optional integer `routineBoundaries`: the gate-round ends and fix-pass ends this run already crossed. The coordinator counts it in its own context and writes it nowhere; a missing field counts as 0, so a fresh coordinator starts at 0. `validateCoordinatorHandback` refuses a packet whose `status`, after trimming, is `gate_round_end`, `fix_pass_end`, the report point name `gate_verdict_posted` or missing, whose `nextAction` is routine and whose `routineBoundaries` is below the cap (`routine_boundary`). A `status` that is null, empty or not a string counts as missing. Its `recovery` names `loop gate-coordination --pr <n> --repo <owner/name>` and the routine action. Each routine boundary is a new step, so a `routine_boundary` refusal at a later boundary with a higher `routineBoundaries` count is not a recurrence under `RECOVERY-COMMAND-REQUIRED`. The count is self-attested.
- A gate round ends when the coordinator records the round's verdict. A fix pass ends after a draft or pre_approval fixer pass with its push and its CI wait. On a round whose open act items are all PR-body items, the fix pass ends only after the body-only `--converged-json` post. On a low-only draft round with a delivered fix (`GATE-EXEC-NO-DEAD-END`), the coordinator posts the converged verdict in the same fix pass, after the CI wait.
- When `gate upsert-verdict` refuses the post because current-head CI is red, the round still ends. The hand-back adds `verdictRefusal` (`{ reason: "ci_red", actListPath }`, the round's judge-pass act list) and sets `nextAction` to `fix_ci_failure`. The next fix pass runs `emit-fixer-work-order.mjs --phase full --ci-file <wait-pr-checks JSON> --act-list-file <act list> --gate <gate>`, where the fresh coordinator locates `<act list>` from state it derives: the judge-pass act list at `tmp/gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/act-list.json` for the refused round (never a copy in the brief, `actListPath` only records it), so the act items and the CI failure feed one fixer order and the round is not repeated (issue 3414). The validator refuses a `ci_red` refusal without the route and answers with a `recovery` field (issue 3420).
- The hand-back is the run's one `SubagentHandback` report under `COORDINATOR-HANDBACK-ONE-REPORT`. Its packet adds four typed fields to the compact relay packet, which still carries `status` and the startup-output path. The `status` names the run-ending case: `gate_round_end`, `fix_pass_end` or `gate_verdict_posted` at a round boundary, any other non-empty value for another run-ending case. The four typed fields are: `pr` (the PR number), `head` (the PR head SHA), `nextAction` (the next action from `loop gate-coordination`, or a hand-back-only route token that `loop gate-coordination` never returns: `fix_ci_failure`, or `await_orchestrator_decision` for a question in a supervised lane) and `workerRunning` (true while any worker the coordinator dispatched still runs). A pre-PR decision stop, a hand-back before any PR exists, sets a non-round-boundary `status` and omits `pr` and `head`; every other packet carries all four.
- A coordinator never sends a round-boundary or fix-pass hand-back while a worker it dispatched runs; the interim hand-back under `GATE-EXEC-HARNESS-JOIN` is unchanged. Before the hand-back, the coordinator writes the packet to a file and runs `dev-loops-run --repo-root <checkout> scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>` (the same launcher prefix as its dispatch pointer; it drops `--repo-root <checkout>` when the pointer names no root), naming the identity of its coordinator work order. Exit 1 means a refusal (its `message` or `recovery` field names the fix) or an unreadable packet. On exit 1 it fixes the cause and runs the check again; it never hands back a refused packet, with one exception: the `execution_required` refusal of a run that no work order pull started (its dispatch named none) is handed back with the packet, the orchestrator treats it as genuine recovery and emits the successor under the replacement rule of Unit coordinator boundaries, and the refused hand-back is never a result. The coordinator never emits or pulls a work order for that run itself.
- The order before a hand-back is fixed: join every dispatched worker, run `validate-coordinator-handback.mjs`, release the runner claim under `RUNNER-HANDOFF-TEARDOWN` only after exit 0, then hand back (the one exception is the `execution_required` hand-back above). A coordinator releases its runner claim before every run-ending hand-back.
- The fresh coordinator re-resolves state with `loop startup --pr <n>` and `loop gate-coordination`. The hand-back names the startup-output path under the compact relay packet rule. A coordinator that started from an issue target runs `loop startup --pr <n>` before the hand-back once a PR exists and names that output; a pre-PR decision stop names its issue-target startup output. The work order cites this rule under `ruleReferences.stateDerivation`, and the coordinator follows that reference to derive state. When the current head carries a `findings_present` gate verdict whose judge verdict has a non-empty act list, the coordinator, fresh or continuing, runs the fix pass on that act list before it takes `nextAction`, unless `loop gate-coordination` returns `resolve_merge_conflicts` (that action goes first) or the head already has an authenticated `no_commit` fixer result (the saved act list is spent, so it takes the no-commit route of the [pre-push review contract](pre-pr-review-contract.md#gate-fix-pass): a full gate round with the open threads as `--known-findings`, not `nextAction`, because `loop gate-coordination` returns `address_review_feedback` while those threads are open).
- `COORDINATOR-CONTINUITY-SOFT-CAP` stays advisory.

<!-- rule: MAIN-AGENT-COORDINATOR-REPORT-READ -->
`MAIN-AGENT-COORDINATOR-REPORT-READ`: The orchestrator reads a coordinator's report before it acts on it.

- Claude Code: When a coordinator notification says the result is "not repeated here", or the coordinator went idle without a delivered report, the orchestrator reads the last assistant message of the coordinator's output file before it resumes or re-asks it.
- Claude Code: The orchestrator sends all decisions for one block in one message.
- Claude Code: The orchestrator reads the latest hand-back before it re-instructs.
- Claude Code: On the next notification of a reporter that named children in flight, read its output file before acting.
- Codex: When native status shows a coordinator was forced to return with an interim child list, follow [Codex active joins](#codex-active-joins). The interim report is status outside the validated final hand-back packet.
- Every harness: A hand-back or pause that lists children in flight and names no run-ending case is interim, whether or not it says so. It is a status, not a result. The orchestrator relays it as a status, does not re-dispatch a listed child, and waits for the reporter's next report while the reporter remains active. A forced Codex return follows the recovery step above.
- Every harness: A report that names a run-ending case (a run-ending case from the Unit coordinator boundaries section, or a gate coordinator's terminal `units_stalled`, `round_retired` or `ci_not_green` hand-back under `GATE-EXEC-HARNESS-JOIN`) is final even when it lists children. The orchestrator treats each listed child as still running. A hand-back that states it is interim under `GATE-EXEC-HARNESS-JOIN` and whose packet status names no run-ending case is interim. When its packet status names a run-ending case, the forced hand-back has ended the reporter's run, so it is final and the orchestrator waits for no further report.
- Every harness: A second hand-back that repeats the report the orchestrator already consumed, by first line and child list, from the same coordinator with the run state unchanged, is a duplicate. This holds for interim reports too and takes precedence over the interim bullet. A report whose packet status names a run-ending case is never a duplicate of a consumed report that named none. The orchestrator reads the state, acts on nothing and relays nothing.
- Every harness: After a pointer dispatch, the orchestrator sends the coordinator no message until the coordinator reports, except an operator decision that is not on the issue or the PR.

<!-- pi-only -->
> **Absolute read-only boundary (Pi).** The main agent must never mutate files tracked by the repository.
> All tracked-file mutations flow through the `dev-loop` async subagent. The one exception is the developer refresh order of `MAIN-AGENT-BASE-REFRESH-WORKER`.

## Contract

The main agent is **read-only** for every file tracked by the repository. Every
write, edit, delete, commit, branch, push, and PR lifecycle operation must flow
through the `dev-loop` async subagent. The exceptions are the orchestrator-owned
operations in [Sanctioned tooling](#sanctioned-tooling): merge, board status
transitions, issue creation, board-item removal, the ADR tripwire waiver, PR close or reopen, and milestone create or edit. The main agent performs them through their wrappers. The one other exception is the developer refresh order of `MAIN-AGENT-BASE-REFRESH-WORKER`: its worker makes and pushes the merge commit through `scripts/loop/refresh-pr-base.mjs`, and the main agent itself runs no `git merge`, `git commit` or `git push` on a lane branch.

This contract is a hard rule, not a default or guideline. The main agent must
never rationalize a direct mutation — not because the work is small, not
because "the user said yes," not because it is running from a worktree.

## Main agent owns (allowed)

- Read, inspect, search any repo file
- `git worktree list`, `git status`, `git log` (read-only git). `git fetch` is also allowed (updates local refs but does not touch tracked working-tree files).
- Issue reads, edits, and comments through the wrappers in the [Sanctioned tooling](#sanctioned-tooling) index (GitHub API, not file mutations)
- Merge through `scripts/github/merge-pr.mjs` (orchestrator-owned)
- Issue creation through `scripts/github/create-issue.mjs` (orchestrator-owned)
- Board status transitions through `scripts/projects/sync-item-status.mjs` or `scripts/projects/move-queue-item.mjs` (orchestrator-owned)
- Board-item removal through `scripts/projects/remove-queue-item.mjs` (orchestrator-owned)
- PR close or reopen through `scripts/github/close-pr.mjs` and milestone create or edit through `scripts/github/milestone.mjs` (orchestrator-owned)
- Issue close through `scripts/github/edit-issue.mjs --state closed [--reason completed|not_planned]` (GitHub API, not file mutations)
- PR reads through `scripts/github/view-pr.mjs` (read-only GitHub API)
- PR listing through `scripts/github/gh-read.mjs pr-list` and issue search through `scripts/github/gh-read.mjs search-issues` (read-only GitHub API; the raw `gh pr list` and `gh search issues` reads still pass the Bash hook)
- Write to `/tmp` or other non-repo paths (e.g., issue body drafts)
- Delegate to the `dev-loop` agent (async, with worktree cwd)
- Dispatch the `discussion` agent as [Issue discussion](#issue-discussion) states
- Report findings, ask questions, get confirmation
- Targeted read-only validation under the repository-pinned Bun 1.4.1 toolchain; local full-repository validation goes only through `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation` inside `dev-loop`

## Main agent must NEVER

- `write`, `edit`, or delete any file tracked by the repo
- `git commit`, `git push` (except ordinary release tag pushes under `MAIN-AGENT-ORCHESTRATOR-PUSH`), create branches, create worktrees
- Run state-changing dev-loops CLI subcommands (`gate`, any state-changing `loop` subcommand, `pr` commands — those belong inside `dev-loop`). The orchestrator-owned operations in [Sanctioned tooling](#sanctioned-tooling) are the exception.
- Delegate implementation to any agent other than `dev-loop`. The one exception is the developer refresh order of `MAIN-AGENT-BASE-REFRESH-WORKER`.

## Dev-loop agent (async) owns

- ALL file mutations in the repo (write, edit, delete)
- ALL git operations (branch, commit, push)
- ALL PR lifecycle (create, draft, review). Merge is orchestrator-owned. See [Sanctioned tooling](#sanctioned-tooling).
- Sub-delegation to developer, fixer, review, quality, docs agents. `developer`/`quality`/`docs`/`fixer`
  sub-delegates COMMIT THEIR OWN WORK before exit (`LOCAL-COMMIT-BEFORE-EXIT`); for a session
  that pushes and opens a PR (the scope `PRE-PR-BEFORE-FIRST-PUSH` in the
  [Pre-push review contract](pre-pr-review-contract.md) defines, on any route) the
  first push is deferred to the pre-PR review step so the branch reaches origin once, already
  cleaned — a sub-delegate commits but does not push. An editing sub-delegate is never told not
  to commit; a `dev-loop` session that wants a single consolidated commit performs the edits
  itself. The `subagent-stop-uncommitted-guard` hook stays enforced for every editing role
  (#1936). It refuses a dirty stop once per stop sequence and allows the second stop with an
  advisory that lists the dirty paths.
  See [Delegation contract](../local-implementation/SKILL.md#delegation-contract).
- On Claude Code a gate coordinator's completion notification is the join signal for its round and is never dismissed as a repeat (`GATE-EXEC-HARNESS-JOIN` in [Gate Review Sub-Loop Contract](gate-review-sub-loop-contract.md)).

<!-- /pi-only -->
## Model tier at dispatch (Pi and Claude)

<!-- pi-only -->
When dispatching a subagent for a routine role without a printed `dispatchPayload` (e.g. `review`,
`judge`, `pre-push-reviewer`), resolve its model with
`node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role <name> --harness pi`
and pass the printed `model` to the async dispatch **only when it is non-null**.
Only exit 0 permits the dispatch; a refused or failed lookup stops it and is never read as `null`.
A Pi subagent cannot call the JS API `resolveRoleModel(config, { role, harness: "pi" })` from
`@dev-loops/core/config/role-routing` (inline `node -e` is forbidden), so the CLI is the instruction.
Use `--role <name>` for a routine role. For a **gate fan-out review angle** (e.g. `correctness`,
`docs`, `acceptance-criteria`) use `gate resolve-role --gate <op> --angle <name> --harness pi`,
which resolves the angle's own `model` or `tier` first, else the review (high) tier, and never the
tier of a routine role with the same name, such as `docs`.
The built-in policy runs routine subagents (`developer`/`docs`/`fixer`/`quality`)
on the low tier, planning (`refiner`) and critical review (the `review` role and gate
fan-out review angles) on the high tier, and lets the conductor (`dev-loop`) inherit.
Built-in Pi tiers are `null`, so with zero config dispatch passes no model override.
Operators opt in by setting concrete Pi ids under `models.tiers.<alias>.pi` (and may
retune `models.roleTiers` / `models.roles`) in `.devloops`.
<!-- /pi-only -->
<!-- rule: MAIN-CLAUDE-DISPATCH-MODEL -->
`MAIN-CLAUDE-DISPATCH-MODEL`: On the Claude harness a dispatching agent resolves the model at dispatch time with
`node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role <name> --harness claude`, which prints
`{ok, role, harness: "claude", model, configErrors}`, and passes `model` as the Agent `model` parameter
**only when non-null**. Only exit 0 permits dispatch; exit 1 or 2 stops the dispatch and reports the `configErrors`. The fixer and coordinator (`dev-loop`) emitters add it to the printed
`dispatchPayload`. The worker emitter also passes the resolved role model in its printed `dispatchPayload` for `developer`, `docs`, `quality` and `refiner`. The gate-coordinator emitter (`scripts/loop/emit-gate-coordinator-work-order.mjs`) passes it in its printed `dispatchPayload` as well. Every other Claude dispatch (
`review`, `judge`, the pre-push reviewer, `discussion`) passes it from the dispatching
agent: the `dev-loop` agent for its own sub-delegates, the `gate-coordinator` for its review and
judge dispatches, the main session for `discussion` and the fresh reader before a slice. A review dispatch uses its angles' resolved model
(`gate resolve-role --gate <operation> --angle <angle> --harness claude`, default: the repo's `models.roles.review` or `models.roleTiers.review`, else the high tier); a unit whose angles resolve to different models uses the `review` role model (`gate resolve-role --role review --harness claude`), per ADR 0278. The Agent `model` parameter takes an alias (`sonnet`, `opus`, `haiku`,
`fable`), so `.devloops` Claude tier values (`models.tiers.<alias>.claude`) should be aliases
for dispatch; no code maps a full model id to an alias.
Review roles stay on the high tier.
<!-- pi-only -->

## Boundary examples

| Operation | Verdict |
|---|---|
| `node <dev-loops-package-root>/scripts/github/create-issue.mjs ...` | Allowed: orchestrator-owned issue creation. It mutates GitHub, not files tracked by the repository. |
| Write to `/tmp/issue-body.md` | Allowed — outside the repo |
| Write to `packages/core/src/foo.mjs` | **BREACH** — must delegate to `dev-loop` |
| `git status` | Allowed — read-only |
| `git commit -m "..."` | **BREACH** — must delegate to `dev-loop` |
| `subagent dev-loop` | Allowed — correct delegation. For resumed queue and direct entries, the orchestrator emits the coordinator work order with `scripts/loop/emit-coordinator-work-order.mjs --input <startup-output-path> --harness <claude or pi or codex> --entry <queue or direct>`, where the input is the startup-output path the coordinator named in its hand-back, and dispatches the printed `dispatchPayload` unchanged. A fresh entry (an issue or PR target with no startup output yet) emits the coordinator work order with `scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude or pi or codex> --repo <owner/name> (--issue <n> or --pr <n> or --spike <path> or --plan-file <path> or --lightweight --lightweight-text <text>)` and dispatches the printed `dispatchPayload` unchanged. A `dev-loop` dispatch whose prompt is not the pointer is denied with the emitter command to run; never a prose brief (ADR 2482, ADR 0106). The main agent never runs `loop startup` |
| `subagent fixer` | Allowed only when called from within `dev-loop`. Emit its work order with `scripts/loop/emit-fixer-work-order.mjs` and dispatch the printed `dispatchPayload` unchanged; never a prose brief (ADR 0107) |
| Claude Code: the `dev-loop` coordinator writes `packages/core/src/foo.mjs` directly | **BREACH** when `DEVLOOPS_COORDINATOR_READONLY=1` is enforced — must delegate to a fresh worker subagent (`developer`/`fixer`/`quality`/`docs`) |
| Claude Code: the `dev-loop` coordinator writes `tmp/gate-findings/...` (gate evidence) | Allowed — ephemeral/gitignored, not a tracked-file mutation |
| Claude Code: the `dev-loop` coordinator runs `bun run verify` inline | **BREACH** — request full validation through `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation` |
| Claude Code: a worker subagent (`developer`/`fixer`/`quality`/`review`) runs a targeted suite | Allowed — targeted verification runs are the worker's job |
| Claude Code: a worker subagent runs `bun run verify` directly | **BREACH** — request full validation through `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation` |

## Dev-loop startup

When a user triggers the dev loop, the main agent must immediately dispatch the
`dev-loop` async subagent. The subagent owns the startup resolver, route selection,
and all subsequent implementation steps. The main agent never runs `node <dev-loops-package-root>/cli/index.mjs loop startup`
directly. It dispatches the pointer of a coordinator work order, never a prose brief (ADR 2482): a fresh entry (the first dispatch of a slice of a multi-slice issue first takes the [fresh reader check](../loop-grill/SKILL.md#fresh-reader-before-a-slice-starts)) runs `scripts/loop/emit-coordinator-work-order.mjs --entry fresh --harness <claude or pi or codex> --repo <owner/name> (--issue <n> or --pr <n> or --spike <path> or --plan-file <path> or --lightweight --lightweight-text <text>)` with the route flags `--review`, `--ui-review`, `--ux-refine`, `--lightweight` and `--auto` that the request names, and a resumed entry runs it with `--entry queue or direct --input <startup-output path>`. The emitter carries the flags and the start values as the typed `startup` field of the context, and the coordinator passes them to `loop startup`. A start from `--plan-file`, `--spike` or an issue-less `--lightweight` names no issue or pull request, so its unit is keyed by a hash of the path or of the text (ADR 2482). `loop startup` takes no text for the issue-less `--lightweight` start: `--lightweight-text` is an input of the emitter only, and the coordinator reads the task from `startup.lightweightText` of its context. For an issue-less start the emitter derives `startup.lightweightKey`, and the coordinator passes it as `loop startup --lightweight-key`.

## Codex fixer dispatch

Inside `dev-loop`, emit `--harness codex` and pass the exact `dispatchPayload` to `collaboration.spawn_agent`. Its only fields are `task_name` (derived from the validated fixer execution identity), unchanged pointer `message` and `fork_turns: "none"`; never append setup or unsupported fields. Rebuilding does not resume an actor. The fresh child learns its rules after the canonical pull from the pinned fixer role template (`agents/templates/fixer.md`, printed by the bound template pull), including truthful runtime provenance under actual managed permissions. Codex has no Claude native role or hook enforcement.

## Async dispatch posture (Pi)

When the main agent dispatches the `dev-loop` async subagent in an interactive session, it MUST
return control to the user after dispatch and MUST NOT call `subagent_wait` to block on
completion. Pi wakes the session when the async run completes or needs-attention.

The only exception is **run-to-completion**: the user explicitly asked for results reported back
before continuing, or a skill must finish within a single turn. In that case the main agent may
wait for the subagent's result before returning control.

Calling `subagent_wait` merely to wait out an async dispatch freezes the interactive session for
the full run.

## Enforcement posture

- Under **Pi**, this contract is enforced by convention and review.
- Under **Claude Code**, the **Edit/Write/NotebookEdit tool** path is enforced **mechanically** by a
  `PreToolUse` Edit/Write/NotebookEdit hook (`.claude/hooks/pre-tool-use-write-guard.mjs`, wired via
  `.claude/settings.json` for this repo's own sessions and via `.claude/hooks/hooks.json` for the
  Claude plugin): the hook classifies a target by the git repository that contains it (not the hook cwd), so tracked files of a loop worktree under `tmp/`, of any other git repository, and git internals (`.git/`) count as repo mutations. An Edit/Write/NotebookEdit whose target is inside such a working tree and not
  gitignored is **denied** when it originates from the main agent, and allowed only inside the
  `dev-loop` subagent context (detected via the neutral `DEVLOOPS_RUN_ID` run-id contract, or
  the dev-loop `agent_type`) or a worker subagent (`developer`/`fixer`/`quality`/`docs`) whose target is in a linked worktree (a main-checkout target stays denied); a generic subagent is not authorized.
  Strict enforcement is opt-in via `DEVLOOPS_MAIN_AGENT_READONLY=1` (default fail-open).
- **Coordinator→worker delegation boundary (#2082).** The same hook enforces the coordinator
  write boundary defined at the top of this document.
- **Coordinator verify-command delegation boundary (#2082).**
  <!-- rule: COORDINATOR-VERIFY-BOUNDARY -->
  `COORDINATOR-VERIFY-BOUNDARY`: the dev-loop coordinator MUST NOT run a known
  code-verification/build entrypoint (`bun run verify`/`bun test`/`vitest`/`npm test`/
  `npm run test`, and the analogous `build` script across `bun`/`npm`/`yarn`/`pnpm`) inline; it
  MUST delegate targeted runs to a fresh worker subagent (`developer`/`fixer`/`quality`) and request any local full-repository run through `node <dev-loops-package-root>/cli/index.mjs gate resolve-validation` instead. Enforced by the
  `PreToolUse` Bash gate hook (`.claude/hooks/pre-tool-use-bash-gate.mjs`), which denies the
  command when the caller's `agent_type` is a coordinator's own (`dev-loop` or `gate-coordinator`).
  For a `gate-coordinator` caller, the deny reason names `gate resolve-validation` for the
  round's validation and a typed observation to the dev-loop coordinator for anything else, because a
  gate coordinator dispatches no worker subagent. Gated by the SAME
  `DEVLOOPS_COORDINATOR_READONLY=1` flag as the write-guard boundary above (default fail-open); a
  worker subagent's `agent_type` is unaffected. The classifier tolerates a wrapping `env`
  invocation carrying either `NAME=value` assignments or common `env` options (`-i`, `-u <NAME>`,
  `-C <dir>`, `-S <str>`, `--`, a bare `-`, and their long forms) before the real executable
  (`env -u DEVLOOPS_COORDINATOR_READONLY bun run verify` is still denied), on top of the bare
  leading-assignment and `nice`/`timeout` wrapper forms already covered.
- **Guarded surface and deliberate ceilings.** Both coordinator boundaries are non-bypassable BY
  THE AGENT only for their GUARDED SURFACE: a dispatched coordinator's (`agent_type: "dev-loop"` or `"gate-coordinator"`)
  `Write`/`Edit` tracked-file mutations and its use of a recognized code-verification/build
  command ENTRYPOINT. Three deliberate ceilings apply:
  1. Bash-driven tracked mutations the contract also forbids (`git commit`/`git push`/branch
     creation) are convention-enforced, not denied by either boundary. A shell file write (`sed -i`, `> file`, `tee`,
     `cp`/`mv`/`rm`) is denied on Claude by `OPS-EDITOR-TOOL-WRITES`, which amends ADR 0080 ceiling 1 (ADR 0328).
  2. The top-level/inline agent (`agent_type: null`) is governed by the separate main-agent
     boundary (`DEVLOOPS_MAIN_AGENT_READONLY`), not by `DEVLOOPS_COORDINATOR_READONLY`.
  3. The verify-command denylist is a targeted classifier of the known invocation shapes; an
     unrecognized wrapper form is not caught.
- A companion `PreToolUse` Bash hook reproduces the `gh pr ready` draft-gate guard.
- A `dev-loop` async subagent should still reject delegation attempts that bypass the contract.

## Non-goals

- Pre-commit hooks (out of scope; the boundary is enforced at the Claude tool layer).
- Changing dev-loop resolver behavior
- Modifying the subagent API itself
<!-- /pi-only -->

## Hook stop class

- On a hand-back that quotes a `stop: process-change` marker, the main agent files the follow-up named by `OPS-HOOK-STOP-CLASS`. An orchestrator brief follows the command-ban scope of `OPS-HOOK-STOP-CLASS`.
