# Copilot PR CI/check normalization contract

This document is the canonical bundled contract for deterministic interpretation of PR CI/check inputs used by Copilot PR follow-up flows.

Installed skill/runtime consumers should read this bundled `skills/docs/` copy via [Copilot CI Status Contract](../docs/copilot-ci-status-contract.md) from the relevant skill directory. Repository-local docs may summarize or link this contract, but they should not redefine it.

## Entry points

Implementation: `@dev-loops/core/loop/copilot-ci-status` (`packages/core/src/loop/copilot-ci-status.mts`).

- `normalizeHeadScopedCiContract({ checkRunsStatus, commitStatus })` normalizes explicit current-head check-runs/commit-status refreshes.
- `deriveLoopCiStatusFromRollup(statusCheckRollup)` excludes loop-derived checks and returns `{ status, excludedFailureDetails }`.

`normalizeHeadScopedCiContract` returns the shared machine-readable shape documented below.

## Loop-derived check exclusion

Exclude all FOUR `.github/workflows/gate-evidence.yml` surfaces before deriving loop CI: the `gate-evidence` commit `StatusContext` (`.context`) and the check runs `gate-evidence-runner`, `gate-evidence-reporter` and `head-declared-keys`. `LOOP_DERIVED_CI_CHECK_NAME` names the first; `LOOP_DERIVED_CI_CHECK_NAMES` holds all four, and workflow tests require every job id in it.

These are derived from loop progress, not independent build/test signals. Missing current-head evidence fails closed to definitive `failure`; that evidence, unresolved threads, stale runners and genuine gate violations remain independently tracked in the loop snapshot. Exclusion applies regardless of conclusion, including historical pending entries and definitive failures; the workflow never posts pending. It also excludes cancelled superseded runner checks without treating cancellation of real CI as green.

`partitionEntriesByCheckName` accepts one name or a set. Both rollup fallback and current-head refresh apply the same exclusion. The detector (`scripts/loop/detect-copilot-loop-state.mjs`) and CI prober (`scripts/github/probe-ci-status.mjs`, `fetchHeadCiState`) exclude the full set from check-runs and the single status name from commit statuses. `watchCiStatus`, `node <dev-loops-package-root>/cli/index.mjs loop watch-ci`, and its thin `scripts/github/wait-pr-checks.mjs` wrapper therefore do not wait on loop-derived entries.

One case holds the head: before `watchCiStatus` settles a head with no other checks, it reads the head's check suites. An unfinished GitHub Actions workflow run keeps a check-less head pending, and a `gate-evidence` run counts, so it holds that head until the run completes. A failed read also keeps the head pending for that poll. When no run is unfinished, it reads the head's checks once more in the same poll and decides from that read, because a run can start and finish between the two reads. `ci.headsNeverCheckless` covers a head whose run never registers.

With independent checks green, exclusion yields ordinary `"success"`, never `"crediblyGreen"`. A genuinely failing neighboring check still yields `"failure"` and remains in `failedChecks`; excluded failures remain visible in `excludedFailureDetails`. Shared-fixture tests pin detector/prober agreement on this exclusion rule.

### Waits

`watchCiStatus` is the one wait for the CI of a PR head. It goes on after a rate limit inside its budget. A `changed` result of `probe-ci-status.mjs` or `wait-pr-checks.mjs` carries `recovery`, the command that waits for the new head. That command keeps the `--timeout` of the call, so after a `reissue` it waits only for the rest of the caller's budget. A wait renews a runner claim only when the command passes the renewal. The wait of an owner whose claim expired by age stops, and its `recovery` is the `pr-runner-coordination.mjs claim` command. A claim file that cannot be read stops the wait of a caller with a run id too, and `recovery` names the file and the claim command. A `--no-claim` wait does not stop.

`ready-for-review`, `pre-pr-ready-gate` and `reconcile-draft-gate` leave the loop-derived entries out of the CI checks they read; an empty remainder is not green. The commit-scoped probe and `rerun-failed-ci.mjs` read workflow runs, so they leave out the runs of the workflow named `Gate evidence` (`LOOP_DERIVED_CI_WORKFLOW_NAME`, `withoutLoopDerivedRuns`); `rerun-failed-ci.mjs --run-id` still acts on a named run. The commit-scoped probe reads a completed run without a known conclusion, and a run list at its read limit, as `pending`. The post-merge step in [Merge preconditions](./merge-preconditions.md) names the read for a full run list.

## Replaced workflow runs

A check of a replaced workflow run does not count. `selectCountedCheckEntries` applies this rule for `merge-pr.mjs` and for every caller of `observeHeadCiSignals`: `probe-ci-status.mjs --pr`, `wait-pr-checks.mjs`, `verify-fixer-disposition.mjs`, `rerun-failed-ci.mjs` and the green-head refresh of `detect-copilot-loop-state.mjs`. `detect-copilot-loop-state.mjs`, `detect-pr-gate-coordination-state.mjs` and `gate resolve-validation` apply it to the PR rollup through `readCountedRollup`. In the two detectors, a moved head or an unreadable second rollup read counts as pending. `detect-pr-gate-coordination-state.mjs` still refuses when its checkpoint evidence read sees another head, because it must not mix the facts of two heads. In `gate resolve-validation`, `ci-only` mode reports an incomplete result for both, and `local` mode omits `currentHeadCi`. `probe-ci-status.mjs --commit` does not apply it.

1. A run is replaced when it ended `cancelled` and the newest later run (highest `run_number`) with the same `workflow_id` and `event` is unfinished or ended `success`. When that newest run ended in any other way, also without checks, every check of the cancelled run counts. A run of the `Gate evidence` workflow replaces no run.
2. When the newest later run ended `success`, a failed or cancelled check of the replaced run still counts unless that run ran every check it has with the same name. A skipped or cancelled check did not run. A check without an Actions job URL always counts. Callers of `observeHeadCiSignals` then apply the cancelled-twin rule below, which drops a cancelled check beside a same-name check that is not cancelled, also a skipped one. `merge-pr.mjs` keeps that cancelled check.
3. Each unfinished run of the head adds one pending entry, unless one of its own checks that the caller counts is already unfinished. Loop-derived gate-evidence checks and checks outside the PR-visible set do not count for this. Runs of the `Gate evidence` workflow add none. A failed check that counts wins over pending.
4. When the run list is unreadable, every check counts, and one pending entry is added while an Actions check suite is unfinished or the suites are unreadable. A used-up rate limit, a refusal or a pacing error with a code on the run list or check suite read is thrown and never reads as green. It does not count as an unreadable list.

The run list, and the check suites when needed, are read before the checks. `merge-pr.mjs` then reads the head and the rollup again and refuses when the head moved. Under `merge.requireCi: false`, a failed check in either rollup read blocks the waiver, also when this rule drops the check. A run that never starts keeps the head pending: cancel it, then re-run it.

### PR wait check-state mismatch diagnostic

The PR-scoped `watchCiStatus` result, including `probe-ci-status.mjs --pr` and
`wait-pr-checks.mjs`, optionally includes `checkStateMismatches`. Each entry is
`{ runId?, name, status, conclusion, completed_at, reason }`, preserving the provider's
fields for a visible, non-loop-derived current-head check run whose status is
`in_progress`, conclusion is `success`, and `completed_at` is a parseable ISO
UTC timestamp (`YYYY-MM-DDTHH:mm:ss[.fraction]Z`). A missing or invalid name is
reported as `unknown`. The reason explains that the check remains
pending because GitHub still reports it as in progress. The list is omitted
when empty; ordinary running checks and completed successes do not produce it.

The diagnostic uses the same head and visible checks as the existing PR wait.
It carries no settlement or approval authority: a mixed check remains pending
even with a green commit-status aggregate, and a single mixed check with no
failures still yields `settled: false`, `ciStatus: "pending"`, no failed checks,
and exit 2 from `wait-pr-checks.mjs --timeout 0`. It does not authenticate an
Actions workflow run or attempt, change normalization, or affect commit-scoped
probing, polling budgets, exit codes, or gate evidence.

`runId` is the integer parsed from the check run's `details_url`
(`/actions/runs/<runId>/job/<jobId>`), and it is omitted for a check that GitHub
Actions does not own. An unsettled result (`pending` or `timeout`) with a mismatch
entry that has a `runId` also carries one `recovery`:
`dev-loops-run scripts/github/rerun-failed-ci.mjs --repo <r> --pr <n> --head-sha <sha> --run-id <runId> --check-state-mismatch`
(`RECOVERY-COMMAND-REQUIRED`). The mode re-reads the head's check runs and re-runs
the whole completed green run (ADR 4090); the check stays pending until GitHub
reports it settled. A coordinator runs the mismatch `recovery` at most once per
head, waits again, and hands back when the mismatch recurs after that rerun. The
script's attempt cap (attempt 3) stays as the backstop. This bound applies to every
wait result the coordinator reads, including the `--ci-file` of the pre-fan-out CI
stop on `pre_approval_gate`. A result with no `runId`, no mismatch or a settled status
carries no `recovery`, except the `changed` status, whose `recovery` is the wait for the new head. Gate coordination names the wait command, with this
`recovery`, in the `agentRemedy` of its draft-branch and `ciHold` pending
`wait_for_ci` results (not the `waiting_for_ci` lifecycle result, the
`round_cap_reached` pending-CI hold or the `mergeable=UNKNOWN` hold).

### Zero-suite local-validation exception

No detector path produces `"crediblyGreen"`, and gate-evidence exclusion never produces it. The value is valid only in a supplied `--input` snapshot. These facts do not authorize self-certifying CI or overriding `none`. If a refresh returns `none`, follow the existing wait/reconciliation policy.

A `none` head has no usable CI result: either no check is registered, or a check was cancelled. When CI is required, `loop gate-coordination` adds this answer to the `reason` of each `wait_for_ci` result with `ciStatus` `none` (not to the `mergeable=UNKNOWN` hold). Run `wait-pr-checks.mjs --timeout 600` once, with each `reissue` that it returns; do not use `--timeout 0`, because it reads only once. Only two results show a head without a check: `settled: true` with `ciStatus: "none"`, and, with `ci.headsNeverCheckless: true` in `.devloops`, `status: "timeout"` with `ciStatus: "none"`, no `reissue` and no check on the head. After any other result, handle the check that exists, and run a cancelled check again. After either of these two results, do not wait again. When the repository has a CI workflow, find out why it did not run and leave the CI settings unchanged. When the repository has no CI workflow, report blocked and ask the operator to choose: add a CI workflow, or run without CI. Then make the chosen change in a pull request. To run without CI, that pull request sets four keys together in `.devloops`: `gates.draft.requireCi: false`, `gates.preApproval.requireCi: false`, `validation.mode: local` and `merge.requireCi: false`. The merge check reads `merge.requireCi` from the base branch, so the operator merges this one pull request on GitHub.

## Inputs

### `normalizeHeadScopedCiContract({ checkRunsStatus, commitStatus })`

- `checkRunsStatus` — normalized head-scoped check-runs status (`success` | `failure` | `pending` | `none`)
- `commitStatus` — normalized head-scoped commit-status status (`success` | `failure` | `pending` | `none`)
- optional `checkRunsUnsupportedCompleted` — `true` when the current-head check-runs probe observed an unsupported/non-success completed conclusion (for example `CANCELLED`, unless the head carries a same-name check-run that is not cancelled, see the cancelled-twin rule below); see the merged current-head exception below

## Output

The returned object always includes:

- `overallStatus` (`success` | `failure` | `pending` | `none`)
- `rollup` (`success`/`failure`/`pending`/`none` booleans; exactly one true)
- `semantics.wait` (`true` when `overallStatus` is `pending` or `none`)
- `semantics.blocked` (`true` when `overallStatus` is `failure`)
- `semantics.timeoutDisposition` (`remain_waiting` for `pending`/`none`; otherwise `not_applicable`)

## Deterministic precedence

The rollup precedence is fixed and policy-agnostic for ordinary normalized status values:
1. `failure`
2. `pending`
3. `success`
4. `none`

Completed `SKIPPED` and `NEUTRAL` check-run conclusions count as non-blocking success-like signals. A completed `CANCELLED` check does not count as a successful readiness signal by itself; cancelled-only snapshots normalize to `none` so CI-dependent gates do not advance on cancelled work. Legacy successful `StatusContext` rollup entries also normalize to `success` instead of being mistaken for pending work.

Cancelled-twin rule: the head check-runs reader (`observeHeadCiSignals` in `scripts/github/observe-head-ci.mjs`) drops a cancelled check-run when the head carries a same-name check-run that is not cancelled. A cancelled run with no such twin keeps the `none` reading with `checkRunsUnsupportedCompleted=true`.

Merged current-head exception: when `checkRunsUnsupportedCompleted=true` and `checkRunsStatus` is `"none"`, the merged `overallStatus` stays `none` even if `commitStatus` is `success`.
