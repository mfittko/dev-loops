# 3826. A subagent re-runs CI through the wrapper, and the wrapper re-runs a named flake

## Status

Accepted — 2026-12-07 ([issue 3826](https://github.com/mfittko/dev-loops/issues/3826)).

Amends [3761](3761-raw-gh-wrapper-only-bash-gate-rule.md): its table denies every actor, and this change adds a row denied only for a subagent.
Amends [0316](0316-ci-smoke-timeout-rerun-route.md): its script re-runs only a timed-out smoke job.
Amended by [4090](4090-check-state-mismatch-names-a-bounded-rerun.md): the wrapper also re-runs a completed green run in the `--check-state-mismatch` mode.

## Context

A fixer that found a flaky non-smoke CI failure ran raw `gh run rerun`, because `rerun-failed-ci.mjs` refused every failure that was not a timed-out smoke job. The raw call bypassed the attempt cap and left no record of the reason.

## Decision

`RAW_GH_WRAPPERS` gets a `gh run rerun` row with `subagentOnly: true`. The Bash gate denies the raw form for a subagent and names `scripts/github/rerun-failed-ci.mjs --pr <n> --head-sha <sha> --job <failed job> --reason <text>`. The main agent keeps the raw form: the Gate evidence recovery of `merge-pr` and a release-run flake have no wrapper.

`rerun-failed-ci.mjs` takes `--job` (repeatable) and `--reason`, and the two go together. The named jobs must equal the run's failed jobs, with the `verify` aggregator excepted. A different set refuses `job_mismatch`. The attempt cap applies as before. The success result carries `jobs` and `reason`. `job_mismatch` names, and `not_smoke_timeout` keeps, the ci-failure fixer order as its recovery, and the `not_smoke_timeout` message names `--job` and `--reason`.

## Consequences

`gh -R o/r run rerun` and the `gh api` re-run endpoints stay uncaught. A fixer can name a job to re-run without proving it flaked, so the `--reason` text is the only record. The `rawGh` rows in `SANCTIONED_COMMANDS` gain an optional `subagentOnly` key.
