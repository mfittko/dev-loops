# 0337. A gate fix pass pushes in the full phase and no delta review or push authority remains

## Status

Accepted — 2026-11-22 ([issue 2937](https://github.com/mfittko/dev-loops/issues/2937), operator decision of 2026-11-22).

Amends [ADR 0323](./0323-pre-push-hook-has-no-push-authority.md): the delta chain code that ADR 0323 left for issue 2937 to delete is deleted, so the delta review no longer runs. Retires [ADR 0168](./0168-draft-gate-low-nit-convergence.md) and [ADR 0253](./0253-low-nit-convergence-at-the-cap-round.md) (the low/nit convergence), [ADR 0180](./0180-post-delivery-residual-evidence-reconciliation.md) (the residual evidence snapshot), and, with the slice that deletes their code, [ADR 0143](./0143-gate-fix-push-authority.md) with its amendments [ADR 0213](./0213-complete-fixer-checkpoint-carry-and-pre-push-closure.md) and [ADR 0219](./0219-sanctioned-close-of-an-abandoned-gate-fix-sequence.md) and their amenders [ADR 0229](./0229-close-sequence-admission-is-atomic-and-liveness-is-activity-based.md) and [ADR 0286](./0286-delta-sequence-ends-at-an-agent-step-and-pr-body-items-leave-the-act-set.md). Accepted records stay unchanged beyond their Status sections.

Slice D2 ([PR 3672](https://github.com/mfittko/dev-loops/pull/3672)): deletes `scripts/loop/check-pre-push-delta.mjs` and its tests, and removes the six rules `PRE-PUSH-DELTA-PINNED-BASELINE`, `PRE-PUSH-DELTA-PATCH-ARTIFACT`, `PRE-PUSH-DELTA-INPUT`, `PRE-PUSH-DELTA-RESIDUE`, `PRE-PUSH-DELTA-EXIT-BOUND` and `PRE-PUSH-DELTA-FRESHNESS` from `skills/docs/pre-pr-review-contract.md`. The rules `PRE-PUSH-DELTA-PUSH-AUTHORITY` and `PRE-PUSH-DELTA-CLOSE-ADMISSION-ATOMIC` keep their markers until a later slice.

Slice D3 of issue 2937: deletes `fix-push-authority.mjs`, `check-fix-push-authority.mjs`, `close-gate-sequence.mjs` (`gate close-sequence`), the authority check in `resolve-pr-conflicts.mjs`, and the `commit_only` phase with its sequence marker, lock and closure code in `emit-fixer-work-order.mjs`. Removes the rules `PRE-PUSH-DELTA-PUSH-AUTHORITY` and `PRE-PUSH-DELTA-CLOSE-ADMISSION-ATOMIC`. A stale `tmp/gate-delta/*.sequence` marker blocks no base merge. Retires [0143](./0143-gate-fix-push-authority.md), [0213](./0213-complete-fixer-checkpoint-carry-and-pre-push-closure.md), [0219](./0219-sanctioned-close-of-an-abandoned-gate-fix-sequence.md), [0229](./0229-close-sequence-admission-is-atomic-and-liveness-is-activity-based.md) and [0286](./0286-delta-sequence-ends-at-an-agent-step-and-pr-body-items-leave-the-act-set.md).

Slice D4 ([PR 3700](https://github.com/mfittko/dev-loops/pull/3700)): deletes `scripts/loop/seal-evidence.mjs`, `packages/core/src/loop/evidence-seal.mjs` and `scripts/github/_legacy-fixer-revalidation.mjs` with their tests, the delta reads, the `--construct` step and the completion input of `scripts/github/verify-fixer-disposition.mjs`, and the fixed-reply guard of `scripts/github/_review-thread-mutations.mjs`. Removes the rule `GATE-EXEC-EVIDENCE-SEALED`. Retires [0149](./0149-authenticated-fixer-completion-construction.md), [0151](./0151-authenticated-legacy-completion-revalidation.md) and [0239](./0239-sealed-evidence-bound-to-producing-run.md).

Slice D5 of issue 2937: deletes `packages/core/src/loop/pre-push-delta-review.mjs` and `scripts/loop/_gate-delta-record.mjs` with their tests and the last delta readers (the `delta-result` and `completion-input` read kinds of `detect-pr-gate-coordination-state.mjs`, `assertFixerReviewBaseline` of `work-order-digest.mjs`, the delta guard of `wait-for-gate-units.mjs`). The act-item helpers that other code still uses move to `fixer-disposition.mjs` and `stale-surface-hits.mjs`. Removes the rules `PRE-PUSH-DELTA-RESULT` and `PRE-PUSH-DELTA-NOT-GATE-EVIDENCE` and the Delta mode section of `pre-pr-review-contract.md`. Retires [0094](./0094-pre-push-reviewer-delta-mode.md), [0131](./0131-pre-push-delta-thread-route-and-decision-record.md), [0150](./0150-pulled-coverage-delta-binding.md) and [0177](./0177-delta-reviewer-patch-artifact.md). Also retires [0259](./0259-delta-lifecycle-refusal-is-a-finding.md), [0261](./0261-sealed-delta-record-never-deleted.md) and [0300](./0300-delta-binding-emit-time-materialization.md), whose mechanism is fully deleted; 0116 and 0141 stay Accepted (0116: the delta review dispatch is gone and the pre-PR dispatch rule of `decideAgentDispatch` stands).

Cleanup ([issue 4292](https://github.com/mfittko/dev-loops/issues/4292)): `scripts/github/verify-fixer-disposition.mjs` requires no per-thread disposition entry and no site coverage record for an act-list handoff. It checks the records a handoff carries. This amends the verifier paragraph of [ADR 0144](./0144-reject-close-judge-rejected-medium-and-low-gate-threads.md).

Cleanup ([issue 4296](https://github.com/mfittko/dev-loops/issues/4296)): `scripts/github/verify-fixer-disposition.mjs` requires no disposition entry for a pinned thread of a work order with `source: "threads"`. A work order that declares no `source` still needs one. This amends the THREAD sentence of [ADR 0146](./0146-read-only-active-fixer-obligation-check.md).

Amended by [ADR 4532](./4532-low-only-draft-round-exits-with-the-converged-post.md): the fix push of a low-only draft round needs no further draft round.

## Context

Every act-list and thread fix pass ran a `commit_only` phase, a delta reviewer, a sealed delta record and a delta decision before the full phase could push. The next gate round reviews the pushed head anyway. The v1.0.12 retro counted three parks that came from delta refusals: a delta that bounded out after three invocations, a delta range that could not bind after a base merge, and a delta that spent all three invocations on missing coverage fields. Seventeen issues describe dead ends of the same mechanism. ADR 0323 already removed the hook that enforced push authority, so the delta no longer protected anything it was built to protect.

The operator decided on 2026-11-22 to delete the delta as push authority.

## Decision

- A gate fix pass uses the existing full fixer phase. The fixer commits, pushes, confirms the remote head, waits for CI and writes a one-line handoff. A full emission takes no delta result, reads no delta record and writes no sequence marker.
- The next gate round at the pushed head judges the fix. The round re-checks each review thread that the fix pass resolved: the reviewer raises a thread again when its fix is missing at that head.
- No replacement tool, check or record is added. The accepted loss is that a bad fix costs one gate round and one CI run.
- The low/nit convergence is deleted with its ADR 0168 and ADR 0253 records. An all-low/nit cap round goes to the fixer and then to the scoped final round. The body-only converged post stays as the exit of a body-only act list.
- The residual evidence snapshot of ADR 0180 is deleted. A fix that a later gate round judges closes its thread through the verdict path.
- The rule `PRE-PUSH-DELTA-TRIGGER` is deleted. The delta code that is left (the checker CLI, push authority, `gate close-sequence`, the `commit_only` phase, the seal and the review core) is deleted leaf first in the following slices of issue 2937. Each of those slices edits only the Status sections of this record and of the retired records whose code it deletes.
- No state on disk needs a migration. After the delta reads are gone no code reads a marker or a record under `tmp/gate-delta/`.

Rejected: keeping the delta as an advisory step (it keeps every record, seal and refusal for no authority), a new "fixes to re-check" section in the reviewer input (a full round already reviews the whole PR diff), and a replacement push check (the operator ruled it out).

## Consequences

A fix commit reaches the PR head before any review of that fix. The next gate round, the CI run and the merge gate bound that exposure. A fix pass can no longer deadlock on a delta refusal, and a fixer needs no sequence state. The deletion removes about 5400 weighted lines over five slices, almost all of them code and tests. Later slices record their progress in the Status section of this record and flip each retired record to Superseded when they delete its code.
