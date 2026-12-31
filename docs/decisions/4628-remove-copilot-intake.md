# 4628. The intake for the Copilot coding agent is removed

## Status

Accepted, 2026-12-31 ([issue 4628](https://github.com/mfittko/dev-loops/issues/4628)).

## Context

Startup and the router told a session to assign an issue to the Copilot coding agent and to wait for its first pull request. Three scripts served this intake: `detect-initial-copilot-pr-state`, `watch-initial-copilot-pr` and `detect-copilot-session-activity`. v2.0.0 moves every GitHub API call to a new client, and this intake is a flow that v2.0.0 does not support. On 2026-12-31 the operator decided to delete it before its calls would move (design item 12 of the issue).

## Decision

1. The three scripts are deleted, with `loop watch-initial` and the states that only they produce.
2. No route, procedure or state answer assigns an issue to the Copilot coding agent or waits for its first pull request.
3. `loop startup --issue <n>` replaces the intake. An issue without a linked pull request routes to `local_implementation` or `issue_intake`. On `issue_intake` the session creates the worktree, implements the issue and opens the draft pull request.
4. These rules are removed: `FACADE-BOOTSTRAP-WATCH-ROUTE`, `FACADE-BOOTSTRAP-QUIET-NO-EJECT`, `FACADE-BOOTSTRAP-ACTION-REQUIRED-NONBLOCKING`, `FACADE-BOOTSTRAP-CLOSED-UNMERGED-RECONCILE`, `FACADE-BOOTSTRAP-FOLLOWUP-REENTRY`, `STOP-INITIAL-COPILOT-001`, `INTAKE-TIMEOUT-ROUTE-ON-SEAM-EXIT` and `INTAKE-TIMEOUT-SURFACE-BUDGET-EXHAUSTED`.
5. `FACADE-BOOTSTRAP-ISOLATED-WORKTREE-CONTINUATION` stays without its bootstrap condition.
6. The Copilot review flow stays: request, probe, withdrawal, review wait and follow-up. The follow-up of a pull request that Copilot opened stays too.

## Consequences

`loop watch-initial` is refused as an unknown command. `loop watch-cycle` no longer waits for a run of the coding agent. An operator who assigns an issue to Copilot outside dev-loops gets no watcher for the first pull request. When Copilot has opened it, `loop startup` routes it to `copilot_pr_followup`.
