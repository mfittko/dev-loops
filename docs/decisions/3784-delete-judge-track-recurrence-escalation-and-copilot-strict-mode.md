# 3784. Delete the judge track, recurrence escalation and Copilot strict mode

## Status

Accepted, 2026-12-11 ([issue 3784](https://github.com/mfittko/dev-loops/issues/3784)).

Supersedes [ADR 0157](./0157-judge-decided-gate-track.md) in full. Amends [ADR 0090](./0090-copilot-converged-once-default.md) for the strict opt-in, [ADR 0127](./0127-act-item-remediation-names-defect-class-and-sweeps-sites.md) for the recurrence escalation, [ADR 0136](./0136-judge-bash-boundary-allows-decision-check.md) for the evidence_only recurrence clause, and [ADR 0320](./0320-cap-exit-from-the-posted-cap-review.md) for the clause that binds an escalated act finding. All other decisions of those records stay in force.

Amended by [ADR 2377](./2377-one-angle-set-per-gate-round.md): the dispatch output no longer keeps `angles` and `groups`.

## Context

Three gate side paths cost code and give nothing back.

The judge track of ADR 0157 has no production reader. `resolve-gate-dispatch.mjs` computed `track` and `trackReason` from `--judge-record`, `--labels` and `--head-sha`, and no script passes `--judge-record`. The gate runbook and `copilot-pr-handoff.mjs` read only `ok` and `mode`.

The recurrence escalation of ADR 0127 never fired. 45 judge-pass result files under `tmp/` carry the field, and every value is `[]` or `null`. No findings-log ledger carries `escalations`. The round cap stop (`round_cap_reached`) and the site sweep of ADR 0127 cover the same defect class.

Copilot strict mode (`refinement.requireCopilotConvergenceAtLatestHead: true`, the opt-in of ADR 0090) has no user. None of the 38 `.devloops` files under the operator's checkouts names the key. The strict branches sit in five scripts and in the shared carry predicate.

Source: [issue 3784](https://github.com/mfittko/dev-loops/issues/3784), slice `dead-paths`.

## Decision

1. `packages/core/src/config/judge-track.mjs`, its `./config/judge-track` export, the `--judge-record`, `--labels` and `--head-sha` flags and the `track` and `trackReason` outputs of `resolve-gate-dispatch.mjs`, the `judgeTrack` input of `resolveReviewProportionality`, and the labels `gate:light` and `gate:reduced` are deleted. The output keeps `mode`, `reason`, `angles`, `groups` and `floors`.
2. `packages/core/src/loop/gate-recurrence.mjs`, its `./loop/gate-recurrence` export, the `GATE-EXEC-RECURRENCE-ESCALATION` rule, and the `escalations` and `escalationsSkipped` fields of `judge-pass.mjs` and of the gate runbook are deleted. Every act item that the judge keeps reaches the fixer. The ADR 0136 clause that an `evidence_only` decision does not count toward recurrence lapses with the escalation, and so does the clause of ADR 0320 and its amenders that lets an operator focus item bind an act finding that the escalation withheld.
3. `refinement.requireCopilotConvergenceAtLatestHead` and `resolveRequireCopilotConvergenceAtLatestHead` are deleted. A config that sets the key fails validation, and the error names the key. `resolveCarriedConvergence` always applies the converged-once rule of ADR 0090. The request tool, the handoff, the detector and `merge-pr.mjs` lose their strict branches, the status `suppressed_post_convergence_docs_only`, the handoff field `suppressedPostConvergenceDocsOnly`, and the merge disposition `docs_only_suppression`. In `merge-pr.mjs` the converged-once check is unconditional.
4. `resolveConvergenceCarryForward` stays with its behavior, because the operator suppression marker of `withdraw-copilot-review-request.mjs` still proves a docs-only or integrate-only delta through it.
5. One Copilot round, the round cap stop and the converged-once carry of ADR 0090 (as amended by ADR 0114, ADR 0190, ADR 0215 and ADR 0237) stay.

Rejected: keeping strict mode as an opt-in (no consumer sets it, and it doubles the carry tests), and keeping the escalation as an advisory field (it never fired in the v1.1.0 window).

## Consequences

A gate round, the handoff and the merge gate run one Copilot convergence rule and one dispatch plan. Revert by restoring the deleted modules, flags and config key from the parent of this change. No checked config changes behavior: no `.devloops` under the operator's checkouts sets the removed key.
