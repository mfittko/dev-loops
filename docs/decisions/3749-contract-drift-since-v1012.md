# 3749. Record the shipped behavior that earlier decisions misstate

## Status

Accepted — 2026-12-02 ([issue 3749](https://github.com/mfittko/dev-loops/issues/3749)).

Amends [ADR 0043](./0043-gate-evidence-verdict-comment-refire.md) for the approve-merge trigger and the recovery of a missed re-fire.

Amends [ADR 0100](./0100-reviewer-verified-items-drive-the-pre-approval-tick.md) for the place of a gate-outcome or merge-outcome condition.

Amends [ADR 0185](./0185-draft-gate-round-cap-and-post-convergence-no-code-commit.md) and [ADR 0343](./0343-operator-decision-sticks.md) for the `resurfaces` match of an operator-decided fingerprint.

Amends [ADR 0197](./0197-closure-round-survives-a-base-only-merge.md) and [ADR 0298](./0298-clean-overlapping-merge-is-not-base-only.md) for the diff base of the closure round.

Amends [ADR 0231](./0231-sanctioned-unresolve-and-cap-round-thread-route.md) for the resolved-thread refusal of the fixer emitter.

Amends [ADR 0314](./0314-gate-rebuild-retires-the-stale-round.md) for the recovery of a crashed unit and the retirement of a body-only round.

Amends [ADR 0338](./0338-size-budget-discounts-removed-lines.md) for the consumers of the discounted size.

Amends [ADR 0339](./0339-low-floors-at-reject-from-draft-round-2.md) for a `failOpen` `defer`.

[ADR 0213](./0213-complete-fixer-checkpoint-carry-and-pre-push-closure.md) is superseded by [ADR 0337](./0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) and takes no edit. This record is the cited owner of its descendant checkpoint carry.

## Context

The v1.0.13 combined retro found contract, decision-record and code drift that each cost gate rounds. This record collects the drifts that touch an accepted ADR. `ADR-SUPERSEDE-NOT-REWRITE` lets an accepted record change only inside its `Status` section, so one amending record is the only place to state the shipped behavior. The code is the source for each clause below.

Issue 2210 found that `gate-evidence.yml` and the `merge-approval.mjs` parser accept different sets of approve-merge lines. A GitHub Actions `if` expression has no line-anchored, case-insensitive regex, so the workflow cannot match what the parser accepts.

## Decision

- ADR 0043: `gate-evidence.yml` also re-fires on an issue comment that starts with `approve merge `, on an edit that removes such a leading line (`startsWith` on the new body and on `changes.body.from`), and on the deletion of such a comment (`comment.body` still carries the deleted body). The canonical marker is the first line. A hand-typed marker on a later line, or a variant that the parser accepts and the workflow `if` does not, authorizes the merge and does not re-fire the workflow. The recovery is to re-run the `gate-evidence` workflow. The `MERGE-ASK-APPROVAL` hook writes the marker on line 1, and a test pins that body, so every sanctioned approval re-fires. The parser and the trigger stay unchanged.
- ADR 0100: a gate-outcome or merge-outcome condition goes on the `Merge conditions, outside the checklist:` line (`ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR`). The generator keeps rendering a legacy checklist row of that kind as prose.
- ADR 0185 and ADR 0343: the findings-log writer keeps `resurfaces` on an act item whose fingerprint the operator decided, whatever file the reworded finding cites.
- ADR 0197 and ADR 0298: the closure round diffs from `fromHead` merged with the current base (`closureDeltaFrom`). The merged-base ceiling is gone. A clean overlapping merge routes to the base-merge route, which reviews the full PR diff.
- ADR 0213: the descendant checkpoint carry (`dispositionCarried` in `packages/core/src/loop/fix-loop-state.mjs`) stays in force. The contracts and agent briefs cite this record for it.
- ADR 0231: the `emit-fixer-work-order.mjs` refusal for resolved threads is deleted. `GATE-EXEC-ROUND-CAP-NO-DECLINE-RESOLVE` has `enforcement: agent`.
- ADR 0314: a crashed unit recovers with `emit-fanout-dispatch.mjs --pending --retry-crashed <unit>`. `retire-gate-round.mjs` stays for a rebuilt briefing. The builder retires a whole posted body-only round.
- ADR 0338: the discounted `wholeLogicLoc` also feeds the cap-brake growth check and the cap-round fix budget.
- ADR 0339: a `failOpen` `defer` on a `low` cluster is not floored. It keeps its disposition.

Rejected for issue 2210: making the parser and the trigger accept one set. The workflow cannot express the parser's regex, and narrowing the parser changes merge authorization.

## Consequences

A reader of an amended record finds this record through its `Amended by` line and takes the clause here as current. The contracts under `skills/docs/` state the same clauses. A hand-typed approve-merge marker that misses the re-fire needs one manual re-run of the `gate-evidence` workflow. A merge reader that sees a stale `gate-evidence` status after such a line can recover without a code change.
