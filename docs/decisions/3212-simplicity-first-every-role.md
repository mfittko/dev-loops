# 3212. Simplicity first binds every role

## Status

Accepted — 2026-12-01 ([issue 3212](https://github.com/mfittko/dev-loops/issues/3212)).

Amended by [4173](./4173-simplest-first-from-the-recommendation-in-a-stretch-spike.md): in a spike with a stretch target, `DESIGN-SIMPLEST-FIRST` applies from the Recommendation on.

## Context

`DESIGN-SIMPLEST-FIRST` bound only the planner. The other roles added complexity on their own. An `--auto` grill grew an issue by about 200 wloc. Reviewers proposed guards for cheap, self-correcting failures, the judge disposed them `act`, and fixers implemented them with no human decision. Two consumer PRs grew about 10 times past their forecast and were closed.

## Decision

`DESIGN-SIMPLEST-FIRST` stays one rule with one ID. Its text now binds every role, and a role that wants an addition with no AC row proposes it to the operator and does not add it. Each of the nine `agents/*.agent.md` files cites the rule before its first `## ` heading, and `skills/loop-grill/SKILL.md` cites it before `## State machine`. Under `--auto`, the grill fills a gap only inside the approach the target already states and lists a new mechanism in the results comment.

The judge disposes a finding whose remedy adds a new file, persisted state or a recovery path that no AC row names as `defer` on a medium or low cluster, `act` with the smallest remedy on a high cluster, and `reject` on an all-nit cluster. This matches `applyJudgeDispositions`, which refuses a `defer` on a high or all-nit cluster; `GATE-EXEC-LOW-ROUND-FLOOR` still floors a low cluster. An `act` item does not authorize such an addition for the fixer, which applies Review Workflow step 4.

## Consequences

The change is prose only. No rule ID, registry entry, finding field, config key or script changes. Enforcement stays with the reviewers, the judge and the operator.
