# Pre-push review contract

Canonical owner for the `pre-push-reviewer` role. It is the pre-PR review phase: a
developer-briefed, fresh-context, general-purpose review pass that runs before
the first push and fixes findings in-tree. Other docs MAY link this contract;
they MUST NOT redefine it.

## Phase position

<!-- rule: PRE-PR-BEFORE-FIRST-PUSH -->
`PRE-PR-BEFORE-FIRST-PUSH`: the pre-PR review MUST run after local implementation
is complete and committed, and BEFORE the first push of the branch and before
`node <dev-loops-package-root>/cli/index.mjs pr create`. Its fixes MUST be applied to the working tree, validated
with the narrowest justified check (re-checked after the final round), and
committed (a follow-up commit or an amend of the last implementation commit), so
the branch is pushed once, already cleaned and validated. In the `local-implementation`
loop it sits between the exit-validation commit (implementation-loop step 11,
`LOCAL-COMMIT-BEFORE-EXIT`, whose first push is deferred to here) and PR creation
(implementation-loop step 12). The phase applies to any session that pushes and
opens a PR, whichever route the startup resolver selected: a tracker-backed or
issue-less `--lightweight` (PR-body-as-spec) session on the local route (the review phase and the `pr create` record check both apply), and any
session on a GitHub-first route that creates the branch and PR itself. On the
GitHub-first routes the step sits before the first push and before `create-pr.mjs`
at `OPS-DRAFT-FIRST-PR` in [Copilot Loop Operations](copilot-loop-operations.md).
The guard: after the final round, the implementer MUST write the review record with `node <dev-loops-package-root>/cli/index.mjs loop pre-pr-review --verdict <clean|findings_fixed> --disposition <none|all_applied|rationale_recorded> (--body-file <file> --issue <n> | --no-linked-issue) [--rationale-file <file>]`, which reads the head from git and is the only writer. With `--disposition rationale_recorded` the command requires `--rationale-file`, a readable file with the reason for each declined finding, and refuses before the scan when the flag is missing or the file is unreadable or blank; the trimmed text is stored in the record as `rationale` and is not integrity-bound. `node <dev-loops-package-root>/cli/index.mjs pr create` refuses with the typed error `pre_pr_review_missing` unless a valid record names the head given by `--head` (else the checked-out HEAD), or an ancestor head when every later change touches docs and tests under the repository classify rules. The head is the local branch or `origin/<head>` when only that exists, and a local branch and `origin/<head>` at different commits are refused. Only branch refs (`refs/heads/<head>`, `refs/remotes/origin/<head>`) count; a same-named tag never does. The only exempt path is a plan-doc promotion branch whose whole `base...head` diff is `.md` files under `docs/phases/`; contract and skill prose under `skills/` needs a record. A hand-built record fails its integrity check. The writer also runs the `PRE-PR-STALE-SURFACE-SWEEP` rescan and refuses on its flag, git-error and empty-range rules. It refuses the write when HEAD moved after the stale-surface scan; rerun the same command with the same flags once HEAD no longer moves.
A session that opens no PR has no pre-PR step: a phase-doc-backed session that
merges locally, a follow-up session on a PR that already exists, or a session on
a Copilot-authored PR.

<!-- rule: PRE-PR-SIZE-CHECK -->
`PRE-PR-SIZE-CHECK`: the developer runs no size check before the PR exists, and no size value refuses `pr create`. The one pre-PR size surface is the `{adrTripwire,sizeBudget}` line that `node <dev-loops-package-root>/cli/index.mjs pr create` prints once the PR exists. The size budget measures review load; a change above `softLoc` is reviewed under the escalated class and is subject to the `size_budget_human_approval` merge precondition that `ADR-TRIPWIRE-EARLY-SURFACE` names as the owner. The draft gate stays the authority (`PRE-PR-GATE-STILL-AUTHORITY`). A spike PR (ADR 0293) uses `pr create --spike-file <findings.md>`, which stamps a no-merge marker in the PR body and keeps the size line advisory; `pr ready-for-review` and `merge-pr` refuse a PR carrying that marker.

<!-- rule: SIZE-RUNTIME-PIN-ACCOUNTING -->
`SIZE-RUNTIME-PIN-ACCOUNTING`: Under the existing classifier precedence, runtime-pin basenames `.nvmrc`, `.node-version`, `.ruby-version`, `.python-version` and `.tool-versions` stay `unknown` for review invalidation and carry-forward. The size budget MUST match the exact base name against this set and exclude their changed lines from both unclassified-source accounting and logic LOC. The independent configured-tier refusal stays in force. A substantially-unclassified warning (an `escalate` outcome with a `size unavailable` reason) MUST name its positive-line unknown contributors, excluding runtime pins, with at most five paths and a `+N more` suffix for the remainder. The size budget also excludes files under `.claude/hooks/_vendor/**` and the generated hook mirrors listed in `HOOK_BUNDLE_TARGETS` from unclassified-source accounting and logic LOC, matching the raw path without separator normalization; the hook mirrors' `packages/core` sources still count.

<!-- rule: PRE-PR-STALE-SURFACE-SWEEP -->
`PRE-PR-STALE-SURFACE-SWEEP`: before dispatching the reviewer, the developer MUST run `node <dev-loops-package-root>/cli/index.mjs loop pre-pr-review --scan [--base <ref>] [--body-file <file> --issue <n> | --no-linked-issue]` and MUST pass its `staleSurfaceHits`, `staleSurfaceTruncated` and `truncatedNeedles` in the review brief. The developer is the only role that runs `--scan`; the coordinator does not run it, because the record command scans the head again. The scan runs the stale-surface scan over `base...HEAD` (base default `origin/<resolved base branch>`) and writes nothing. With `--body-file` and `--issue` it also compares the PR body's In scope and Non-goals items with the linked issue body (the Acceptance criteria and Definition of done sections are not compared: `pr create` renders them from the issue matrix); a PR item missing from the issue and an issue item missing from the PR are hits (PR-side sites are `pr-body/<section>:<n>`, issue-side sites `issue-body/<section>:<n>`), and a PR with no linked issue (PR body as spec) omits both flags. `--no-linked-issue` is refused, in the scan and in record mode, when the checked-out branch slug names an issue (`[<prefix>/]issue-<N>[-<slug>]`); the refusal's `recovery` names `--body-file <pr-body-file> --issue <N>`. A detached HEAD or a slug without an issue number keeps the flag. A linked issue without a valid AC/DoD matrix yields one `issue-body/issue-matrix` hit, which the reviewer judges like any other hit. When the linked issue has no In scope section, the In scope comparison is skipped and the other sections are still compared. Any git error fails the scan, and so does an empty scan range (the merge-base of the base and HEAD equals HEAD). The record writer MUST rescan at the current head and refuses unless it gets `--body-file` with `--issue`, or `--no-linked-issue` (PR body is the spec); the two forms are mutually exclusive. A hit is advisory input to the reviewer: the record writer accepts a record with unaddressed hits, never refuses on a hit (ADR 4077). The sweep is not gate evidence (`PRE-PR-NOT-GATE-EVIDENCE`).

<!-- rule: LOCAL-DEV-SIZE-STOP -->
`LOCAL-DEV-SIZE-STOP`: the developer MUST stop and hand back for scope review when the change touches files outside the planned phase or delivers outcomes beyond it. The planned phase is its stated outcome, its AC rows and, when present, its forecast `files=` list. No fixed LOC number triggers the stop.

<!-- rule: LOCAL-DEV-METRIC-LOOP -->
`LOCAL-DEV-METRIC-LOOP`: a metric row is an AC / DoD matrix row whose criterion compares a measured value with a number (at most, at least, below, above) and whose evidence cell names the measurement command. After the slice is built, the developer MUST run the command of each metric row. On a miss, the developer attributes the miss to its sources, fixes the largest source inside the planned phase, runs the command again and records the value. The developer repeats this until every metric row holds or a loop stop applies. A pass is one fix and the re-measurement after it, counted over all metric rows together. A loop stop applies when six passes ran, or when the next fix leaves the planned phase (`LOCAL-DEV-SIZE-STOP`), changes a rule, a refusal or a recovery, or weakens what a kept test proves. The developer MUST NOT relax a target. On a stop, the developer returns the stop as a blocker with the stop condition, the first measured value, the value of every pass, each remaining source with the rule or kept test a fix would change, and the two options: relax the target to the measured value, or widen the planned phase. The coordinator raises it as a `scope_departure` question (`MAIN-AGENT-OPERATOR-QUESTION-SCOPE`).

## The review pass

<!-- rule: PRE-PR-ONE-FRESH-REVIEWER -->
`PRE-PR-ONE-FRESH-REVIEWER`: the developer MUST hand a mandatory REVIEW BRIEF to
exactly ONE fresh-context, general-purpose reviewer per round (a round-two
re-review runs one reviewer too; see `PRE-PR-BOUNDED-TWO-ROUNDS`). The brief is a
developer-authored prompt stating what changed, what to scrutinize, known risks
and tradeoffs, and where the implementation cut corners. The reviewer MUST NOT be
a fixed angle: it reviews holistically per the brief. This is distinct from the
single developer self-check (`LOCAL-DEV-SELF-CHECK-NO-FANOUT`), which the
implementer runs against the plan; the pre-push reviewer MUST be a separate
fresh-context agent. The reviewer returns findings only and MUST NOT edit the
tree; the implementer applies the fixes. The brief MUST name the
artifact paths the reviewer reads
and the read-only evidence rule (evidence is a file:line or test path:line read
from disk; the reviewer runs no tests or builds), and
MUST NOT prescribe `sed`, a pipe to `head`, or test execution.
For every change, the brief MUST also direct the reviewer to help text and
documents that the change made stale, and to a test for each acceptance criterion
that behavior can prove (`VALIDATE-COVERAGE-ADMISSION` still decides which test
is needed).

The reviewer MUST run with the adversarial-enumeration checklist below.

### Harness-specific dispatch

The reviewer is dispatched per harness, always with the brief as the reviewer's
task and the config-resolved model (see below) passed only when non-null:

- Claude Code: dispatch the built-in `general-purpose` subagent type with the
  brief as its prompt and the resolved model as the Agent `model` parameter.
- Pi: dispatch one fresh subagent with the brief as its task (a general-purpose
  reviewer; the PR-bound `review` gate procedure does not apply). Resolve the
  model with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role pre-push-reviewer --harness pi`
  and consume only exit 0, as `PRE-PR-MODEL-CONFIG-RESOLVED` states.
- Codex: run `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role pre-push-reviewer --harness codex`
  from the target repo and consume only exit 0. Forward `nativeOverrides`
  unchanged to `collaboration.spawn_agent` with the brief and `fork_turns: "none"`.
  Omit absent fields; config or native rejection stops dispatch without fallback.
  Follow [Generic Codex dispatch](main-agent-contract.md#generic-codex-dispatch)
  for role/setup reads and source-worktree qualification. This is a routine role,
  never a lifecycle fan-out angle.

### Adversarial-enumeration checklist

For any new or changed filesystem, parse, or diff seam the brief MUST direct the
reviewer to enumerate, at minimum:

- errno classes (missing, permission, not-a-directory, already-exists)
- symlink handling for both a file target and a directory target
- rename and move across the seam
- empty input and empty file
- malformed input (for example a malformed heading in a parsed doc)
- path normalization (relative, absolute, `..`, trailing slash)

This list is the floor. A seam with other adversarial surface obliges the brief
to name it too.

## Reviewer model (harness-agnostic, config-resolved)

<!-- rule: PRE-PR-MODEL-CONFIG-RESOLVED -->
`PRE-PR-MODEL-CONFIG-RESOLVED`: on Codex, the reviewer MUST use the role selector above,
which resolves model and effort together from `models.harnesses.codex.roles` or
`.tiers` with shared `models.roleTiers`; no legacy concrete values are borrowed.
On Claude/Pi the pre-push reviewer's model MUST be resolved
with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role pre-push-reviewer --harness <claude|pi>`.
Only exit 0 permits the dispatch; a refused or failed lookup stops it and is never
read as `null`. No model literal is hardcoded in this phase's prose,
tooling, or dispatch. The resolved model MUST be passed to the dispatch only when
it is non-null (the existing tier-at-dispatch contract); `model: null` on exit 0
passes no override and inherits the session model. Operators opt into a concrete
strong model per harness in `.devloops` via `models.tiers.<alias>.<harness>`
mapped through `models.roleTiers.pre-push-reviewer` (or a direct `models.roles`
override). Each harness value MUST be a model token that harness's dispatch
accepts. On the Claude Code harness the Agent-tool `model` enum accepts only
`sonnet|opus|haiku|fable`, so an operator opting into Fable sets `fable` (the
underlying model identity is `claude-fable-5-1`).

## Findings are ephemeral

<!-- rule: PRE-PR-EPHEMERAL-NO-ARTIFACTS -->
`PRE-PR-EPHEMERAL-NO-ARTIFACTS`: the pass MUST be ephemeral. Findings are applied
directly to the working tree and then live and die in the pass. It MUST NOT
create a pull request, a comment, a review thread, or a Copilot round.

## Bounds

<!-- rule: PRE-PR-BOUNDED-TWO-ROUNDS -->
`PRE-PR-BOUNDED-TWO-ROUNDS`: the pass MUST NOT exceed two internal rounds and
MUST NOT run more than one general-purpose reviewer per round; after at most two
rounds the branch is pushed once. It MUST NOT fan out to multiple reviewers. The
round-two re-review verifies the applied fixes with a fresh-context reviewer: the
same reviewer continued when the harness supports agent continuation, otherwise
one new fresh-context dispatch.

## The fan-out gate stays the authority

<!-- rule: PRE-PR-GATE-STILL-AUTHORITY -->
`PRE-PR-GATE-STILL-AUTHORITY`: the pre-PR pass is a cheap pre-filter, not a
replacement for the gate. After the push, the full fresh-context fan-out
`draft_gate` and `pre_approval_gate` lifecycle MUST run unchanged and remains the
authority for merge readiness.

<!-- rule: PRE-PR-NOT-GATE-EVIDENCE -->
`PRE-PR-NOT-GATE-EVIDENCE`: the pre-PR pass is NOT a lifecycle-gate fan-out. It
MUST NOT produce gate evidence: no `resolveGateAngles` run, no fan-in disposition
ledger, no gate verdict comment.

## Gate fix pass

The dev-loop coordinator dispatches the Phase 4 fixer. A gate fix pass emits a full-phase fixer work order from the act list or the unresolved threads (ADR 0337). The sources are the gate judge's act list and the thread route, which passes the `capture-review-threads --unresolved --bodies` output for the same repo and PR with `--threads-file` instead of `--act-list-file`, plus `--repo` and `--pr`. External threads are judged first (`EXTERNAL-REVIEW-JUDGE-BEFORE-FIX` in [copilot-pr-followup](../copilot-pr-followup/SKILL.md)), and `--threads-file` takes the judged capture, or the original capture on `judgeSkipped`. With no unresolved thread, the operator focus `round` is the one act item, and the emission passes the same `--operator-focus-file`. The fixer commits, pushes, waits for CI and writes `{ headSha }`. The next gate round judges the fix at the pushed head, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`.

A pass in which the fixer makes no commit hands back the unchanged head. The coordinator then posts each declined or deferred thread reply with `reply-resolve-review-thread.mjs --disposition rejected|deferred`; that helper refuses only a `fixed` reply, so no full-phase refusal is bypassed. When open threads stay unresolved after those replies, the next step is a full gate round at the unchanged head with the open threads as `--known-findings`.

After a pushed candidate X is contained by live H, the disposition verifier can
deliver open threads at H while preserving X's authenticated report.
It checks historical root ranges and every intervening commit before delivery.
A merge of the base branch between X and H passes when `fixerEmitCarryAccepts`
proves it, X..H holds no PR-own non-merge commit and the site file is
unchanged (ADR 0330).
`thread_site_changed` or `thread_site_unverifiable` names the open thread for
the full `pre_approval_gate` input on a ready PR; on a draft PR it names the next
`draft_gate` round with the thread in `--known-findings`. LEFT-side or missing
coordinates, deleted/binary files and nonlinear history use this conservative
fallback. Current-head CI and the existing draft boundary still apply. An
unresolved gate-authored thread can still block admission to that full round;
recovery admission remains a tracked gap in the [fix-loop state graph](https://github.com/mfittko/dev-loops/blob/main/docs/fix-loop-state-graph.md).
No carried disposition is a gate verdict.

After the push is confirmed and CI is green (ADR 0166), an act-list or threads gate fix order ends at the `{ headSha }` handoff and runs no verifier step (ADR 0337). When the fixer's CI wait ends in `ci_pending`, the order ends at the same handoff with `"ciState": "pending"` (ADR 4326). A review-body order writes its disposition handoff and runs
`verify-fixer-disposition.mjs --repo <owner/repo> --pr <n> --head-sha <sha> --fixer-plan <plan>`;
follow the source and live-root checks in `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY`. The verifier reads the handoff as written.

Explicit full `operation: complete` requires the authenticated `completesExecution` root `{ executionIdentity, heads[] }` (pull refuses without it) and consumes already-reviewed delivery with empty source
selectors, exactly one authenticated ACT/THREAD/`ci-failure` source (for the `ci-failure` act-list rider, see the [gate fixer contract](gate-fixer-contract.md)) and only its own output authority.
Follow `GATE-EXEC-FIXER-DISPOSITION-BOUNDARY`; THREAD reports no ID outside its pinned IDs, without ACT/history.
Preserve bootstrap/hash checks and immutable output; perform no source validation, stage or commit. Follow the completion order for the sole permitted push of the authenticated candidate to the verified branch when the remote trails it.
Complete task prose overrides generic guidance and quoted JSON task fields without rewriting that evidence.

## Cross-references

- [Local Implementation](../local-implementation/SKILL.md): `LOCAL-PRE-PR-REVIEW-BEFORE-PUSH` wires this phase into the implementation loop; `LOCAL-DEV-SELF-CHECK-NO-FANOUT` and `LOCAL-COMMIT-BEFORE-EXIT` are the adjacent steps.
- [Copilot Loop Operations](copilot-loop-operations.md): `OPS-DRAFT-FIRST-PR` reaches this phase on the GitHub-first routes, before the first push and before `create-pr.mjs`.
- [Main-agent contract](main-agent-contract.md): model tier at dispatch (`gate resolve-role`, pass the override only when non-null).
- [PR Lifecycle Contract](pr-lifecycle-contract.md): the post-push gate/Copilot/approval sequence this pass pre-filters.
- [Gate Review Sub-Loop Contract](gate-review-sub-loop-contract.md): the fan-out gate that remains the authority.
- [dev-loop SKILL](../dev-loop/SKILL.md) and the fixer agent (`agents/fixer.agent.md`): the gate fix pass commits, pushes and hands back `{ headSha }`.

<!-- rule: PRE-PR-DEVELOPER-SELF-CHECK -->
`PRE-PR-DEVELOPER-SELF-CHECK`: before writing code, the developer MUST read the pulled brief (the execution context and its bound role template) and apply its constraints and review-angle criteria while writing each change. Use the template lookup command when the bound template lists an angle's criteria in place of its full prompt. Nothing records the self-check (ADR 3966). A lane that still passes `--self-check-file` to `loop pre-pr-review` reruns the command without it. The self-check produces no lifecycle-gate evidence and runs no reviewer fan-out (`PRE-PR-NOT-GATE-EVIDENCE`, `LOCAL-DEV-SELF-CHECK-NO-FANOUT`).
