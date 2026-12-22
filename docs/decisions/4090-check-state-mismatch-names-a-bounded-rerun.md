# 4090. A check-state mismatch names one bounded rerun of the head workflow run

## Status

Accepted, 2026-12-15 ([issue 4090](https://github.com/mfittko/dev-loops/issues/4090)).

Amends [3826](3826-gh-run-rerun-wrapper-and-named-job-rerun.md): the wrapper also re-runs a completed green run, in one mode.

## Context

GitHub twice reported a check run as `in_progress` with `conclusion: success` and a `completed_at` time, while its workflow run was `completed` and `success`. `wait-pr-checks.mjs` listed the check under `checkStateMismatches` and stayed `pending` (issue 3562), so two lanes lost two full 540 s waits each and stopped. A rerun of the whole workflow run cleared both cases. `rerun-failed-ci.mjs` refused a green run with `run_succeeded` and only ran `gh run rerun --failed`.

## Decision

Each `checkStateMismatches` entry gains `runId`, parsed from the check run's `details_url`. A `pending` or `timeout` wait result with such an entry carries one `recovery`, the `rerun-failed-ci.mjs --check-state-mismatch --run-id <runId>` command. The mismatch keeps no settlement authority (issue 3562).

`--check-state-mismatch` requires `--run-id` and excludes `--job` and `--reason`. It requires the run to be completed green and a fresh check-run read to show a mismatch owned by that run, then runs `gh run rerun <id>` for the whole run. It keeps the attempt cap. Its refusals are `run_not_green`, `no_check_state_mismatch` and `attempt_cap`, each with a `recovery`.

Gate coordination names the wait command in the `agentRemedy` of its CI `wait_for_ci` results. A coordinator runs the `recovery` at most once per head.

Rejected: settling the mismatched check (reverses issue 3562), a new rerun script, a rerun of the mismatched job only (unverified for this state), and an automatic rerun inside the read-only wait.

## Consequences

A lane that meets the mismatch ends the stall after one wait. A check that Actions does not own has no `runId` and no recovery. Rollback: `git revert` of the PR.
