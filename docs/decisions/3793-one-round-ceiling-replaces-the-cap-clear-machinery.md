# 3793. One round ceiling per gate replaces the cap fix budget and the past-cap clear machinery

## Status

Accepted, 2026-12-12 ([issue 3793](https://github.com/mfittko/dev-loops/issues/3793)); operator decisions by the ask tool on 2026-12-03 and 2026-12-12.

Amended by [4211](./4211-closure-round-at-an-unchanged-head-is-a-full-round.md): round N+1 or N+2 at an unchanged head runs as a full round, and the remaining closure refusal names a recovery.

Amended by [4213](./4213-operator-round-grant-past-the-cap.md): point 4 gains a second operator exit, a signed grant of one round, next to the one-time focus-file exit.

Amended by [4202](./4202-a-posted-clean-verdict-makes-a-closed-round-clean.md): the clean-round test of the base-merge closure round also reads the posted verdict.

Amended by [4579](./4579-orchestrator-forecast-raise.md): in point 6 the orchestrator raises the forecast line once per PR under a rule, and the operator decides every other growth stop.

Supersedes [ADR 0322](./0322-cap-brakes-and-the-scoped-final-round.md) (as amended by [ADR 0324](./0324-draft-cap-two-and-scoped-draft-exit.md), [ADR 0327](./0327-delete-the-non-convergence-brake.md), [ADR 0329](./0329-direct-focus-file-clears-cap-brake-stops.md), [ADR 0345](./0345-a-question-never-blocks.md) and [ADR 3746](./3746-cap-fix-budget-exempts-adr-records.md)), [ADR 0329](./0329-direct-focus-file-clears-cap-brake-stops.md) and [ADR 3746](./3746-cap-fix-budget-exempts-adr-records.md).

Amends [ADR 0251](./0251-soft-round-cap.md) (as amended by [ADR 0288](./0288-open-act-list-routes-to-the-fixer.md) and [ADR 0345](./0345-a-question-never-blocks.md)) for the "high without `judgeFix`" blocker and the past-cap high, [ADR 0324](./0324-draft-cap-two-and-scoped-draft-exit.md) for the single scoped round, [ADR 0320](./0320-cap-exit-from-the-posted-cap-review.md) (as amended by [ADR 3544](./3544-operator-focus-directive-channel.md) and [ADR 3784](./3784-delete-judge-track-recurrence-escalation-and-copilot-strict-mode.md)) for the clear, and [ADR 0282](./0282-fixer-emit-verdict-carry-ignores-gate-tooling.md) for the sentence "A round after the cap round stays refused".

## Context

The gate round cap and its brakes cost more operator time than they save. The follow-up audit of [issue 3753](https://github.com/mfittko/dev-loops/issues/3753) (comment 7402822119, section 2) counted 31 in-lane operator questions from the cap between 2026-11-25 and 2026-12-01: 19 past-cap item decisions, 5 `cap_fix_over_budget` stops and 7 dead ends in the cap machinery. In all 24 item and budget decisions the operator took the recommended fix or clear option. The machinery took about 50 commits and 16 ADRs. It also has its own defects: the clear predicate lived in three readers with different scopes, and 7 of 13 budget stops tripped on an added file alone.

Late highs are real. In 86 draft PRs under cap 2, draft rounds 3 and 4 found 5 of 24 draft highs, among them the PR 3733 `env -S` merge-pr bypass at draft round 4. Pre_approval round 3 of PR 3442 found two forged-approval highs.

The `growth_past_forecast` brake fired after draft_gate rounds 1, 2 and 3 of PR 3968 and after rounds 1 and 2 of PR 3945, although the operator had cleared it for every later round at round 1. A clear needs a decision for every act fingerprint of the round, and every round has new fingerprints, so a standing decision could not be recorded once. Issue 3783 closed without the fix for this (audit row B6).

## Decision

One hard ceiling per gate. With `gates.<gate>.maxReviewRounds` N (`0` disables the ceiling):

1. Rounds 1 to N are full rounds. Rounds N+1 and N+2 are scoped rounds. A round past N+2 is refused for the operator (`round_cap_reached`). `decideCapRound` has no `fixBudget` input and no `cap_fix_over_budget` reason.
2. The scoped round keeps the shape of ADR 0322: the bundle over the PR-own delta since the previous round head (`resolveClosureRound`), the question "Does this diff add behavior beyond the finding?", and a judge that acts only on a `high`, a regression or an unmet AC row. Its act list goes to the fixer with no operator question. The poster, the coordination evaluator, `resolveDraftOpenActList` and the fixer emitter treat rounds N+1 and N+2 like the rounds below the cap.
3. Security floor: past round N an open `high` act item from `threat-model` or from a security angle (`isSecurityAngle`) composes `blocked` with `round_cap_reached`, and the stop clears when the operator focus file holds a decision for every open act fingerprint of the latest closed round, the security item included, which then routes it to the fixer. A `high` from any other angle goes to the fixer. `pastCapBlockers` loses the `scoped` option and the "high without `judgeFix`" branch. The per-item blockers that stay from round N on are severity integrity and a defer or reject of a `high` or `failOpen` item. `validateJudgeVerdict` refuses an act disposition without a non-blank `fix`, so every act item carries a `judgeFix`.
4. Operator exit past the ceiling: a direct `--operator-focus-file` with a `decision` for every act fingerprint of the latest closed round raises the ceiling by one round. Round N+3 runs as one more scoped round, and the round after it is refused again. An issued fixer plan alone clears nothing. The refusal names the open act fingerprints of the latest closed round and every command that takes `--operator-focus-file`: `loop gate-coordination`, `write-gate-context.mjs`, `upsert-checkpoint-verdict.mjs` and `emit-fixer-work-order.mjs`.
5. The cap fix budget and the past-cap clear machinery are deleted: `capFixBudgetFacts`, `actSetHeld`, `actSetAlreadyHeld`, `capStopFacts`, `decisiveBasis`, the union branch of `operatorClearsCapStop`, the issued-plan read of `operatorDecidedLatestRound`, `notClearable` and `resolveCapFixMaxLines`. The `gates.capFixMaxLines` key stays in the strict schema and has no effect, as `minLoc` does.
6. Growth acceptance is a second form of the operator decision. The growth brake and `GROWTH_FACTOR` stay. On the first `growth_past_forecast` stop of a PR the operator decides once. With the operator's approval, an agent raises the forecast line under `## Size forecast` of the linked issue to the accepted `wholeLogicLoc`. `loop gate-coordination` reads that line live on every call, so the brake stops again only above twice the accepted value. The `growth_past_forecast` reason names this exit beside the per-round focus decision. The edit changes no digest that the running lane reads: `computeSpecDigest` hashes acceptance criteria, definition of done, non-goals and scope only, and `spec_changed_since_grill` gates queue pickup only. A forecast edit without the operator's approval and a re-grill still clear nothing.

This narrows ADR 0322, which let the operator clear a stop only through an operator focus item. The kept parts of ADR 0322 are the growth brake, the scoped round shape and the rule that the brakes add no persisted state.

Records that stay and constrain the decision: [ADR 0195](./0195-seam-threat-model-derivation.md) (a security-sensitive seam diff never drops the threat-model angle, so the floor has its angle on such a diff), [ADR 3544](./3544-operator-focus-directive-channel.md) (a cap-round blocker refuses `round_cap_reached` before an operator focus item binds; the security floor keeps that order), [ADR 0337](./0337-gate-fix-pass-pushes-in-the-full-phase-no-delta-review.md) (an all-low or all-nit cap round goes to the fixer and then to the scoped round), [ADR 3749](./3749-contract-drift-since-v1012.md) (the discounted `wholeLogicLoc` feeds the growth check; its fix-budget clause lapses with the budget) and [ADR 3784](./3784-delete-judge-track-recurrence-escalation-and-copilot-strict-mode.md) (the round cap stop stays).

Rejected alternatives: keep the past-cap operator question for every finding (19 of 31 cap questions, and the operator always took the recommended option); a security floor at every round past N for every `high` (non-security highs carry a `judgeFix` and the next scoped round verifies them); a persisted `acceptedWloc` record for growth (ADR 0322 adds no persisted state and the forecast line already is that value); a growth stop that fires only when a head first crosses twice the forecast (it never stops again, also at ten times the forecast); the softLoc floor of audit row B6 (PR 3945 stopped at 401 and 406 wholeLogicLoc, above softLoc 400); deleting the growth brake (ADR 0322 added it after consumer PRs grew from about 600 and 320 wloc to about 4700 lines unattended).

## Consequences

Against the observed data the ceiling asks about 3 draft lanes and 1 pre_approval lane instead of 19 item questions, and the forecast edit replaces one hand-back, one focus file and one dispatch per round with one per PR. About 370 lines net leave the code.

Accepted risk (operator decision, 2026-12-12): only `threat-model` and the `security` angles keep the operator stop for a late `high`. A late `high` from `holistic` or `correctness` reaches the fixer within the two extra rounds without an operator look, also when it is security-relevant. The next scoped round and `pre_approval_gate` review the fix. A focus file that decides each open act fingerprint of the latest closed round allows one more scoped round once. The round after it is refused again, and the operator then raises `gates.<draft|preApproval>.maxReviewRounds` or retires the PR route. The brake reads the largest wloc of all forecast lines, so a raised line for one slice also raises the bound for the later slices of the same issue.

After the 20th PR that follows landing merges, the post-landing monitor of issue 3793 counts operator cap and growth questions and post-merge fix PRs for those 20 PRs and for the 20 PRs before landing. If post-merge fixes rise, the operator question past round N returns.

The slice `round-count` of issue 3793 changes how rounds are counted and supersedes ADR 0189 in its own record.
