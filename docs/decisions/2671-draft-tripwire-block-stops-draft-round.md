# 2671. A draft-round ADR tripwire block stops the round itself, not just the ready flip

## Status

Accepted, 2026-12-24 ([issue 2671](https://github.com/mfittko/dev-loops/issues/2671)).

Amends [ADR 0123](./0123-adr-tripwire-early-surface.md) for the timing of the tripwire block on a draft PR, and for the no-resume clause.

## Context

`ADR-TRIPWIRE-EARLY-SURFACE` kept a tripwire `block` advisory on a draft PR until the current head carried clean `draft_gate` evidence, and only then returned `nextAction: resolve_adr_tripwire`. A commit that adds a decision-shaped change after `pr create` still let `loop gate-coordination` return `nextAction: run_draft_gate`, so the coordinator spent a full `draft_gate` round on a head that still needed its decision record. The record then landed in the fix commit, and the new head needed another draft round — costing one of the two rounds `GATE-EXEC-ROUND-CAP` allows by default.

Evidence: PR 4069 (2026-12-15) ran draft round 1 at a head the tripwire already blocked; the missing record landed in the next fix commit, and the round had other findings too, so no extra round is proven there. PR 2827 (2026-10-18) is a clearer case: the tripwire passed at `pr create`, a fixer commit added a trigger, and the first stop came at the ready flip, costing draft rounds 5 and 6 (about 24 minutes); the contract-doc trigger of that case is gone (ADR 3782), but the late-stop route was unchanged until this record. Frequency on `main` since 2026-12-12: 5 of 282 merged commits tripped the tripwire; three landed the record before or within two minutes of `pr create` (no round lost), one used the operator waiver line, and PR 4069 is the one case a round may have been lost to this timing. Source: [issue 2671](https://github.com/mfittko/dev-loops/issues/2671).

## Decision

1. `applyEarlySurfaceGuard` (`packages/core/src/loop/pr-gate-coordination.mjs`) returns `nextAction: resolve_adr_tripwire` for a draft PR as soon as the tripwire outcome is `block`, even while `nextAction` would otherwise be `run_draft_gate` (no clean current-head `draft_gate` evidence yet). The return forbids both `run_draft_gate` and `mark_ready_for_review`, and its `reason` names both `ADR_TRIPWIRE_REMEDIES`: adding a decision record, or the operator's `adr-tripwire:allow` line.
2. The size budget and an `unknown` tripwire outcome stay advisory before a draft round, unchanged: the new return reads only the tripwire's `block` outcome. The existing ready-boundary behavior (a tripwire block, an unknown outcome, or a size block, each evaluated once current-head `draft_gate` evidence is clean) is untouched.
3. No-resume clause: the orchestrator MUST NOT resume the coordinator at the same head and PR body while the result still reports `resolve_adr_tripwire`, except to add the decision record — a fresh coordinator writes the record, pushes it, waits for CI, and runs `loop gate-coordination` again at the new head.

Rejected alternatives: a prose rule telling the coordinator to hold the round while `nextAction` says `run_draft_gate` (the coordinator would have to act against the tool output); a hard refusal in `write-gate-context.mjs` (adds a guardrail for a recoverable mistake, `PURPOSE-GUIDANCE-FIRST`); stopping a draft round on an `unknown` tripwire outcome too (no evidence of a lost round from it, and the ready boundary already stops on it); evaluating the tripwire on a ready PR as well (none of the 5 cases since 2026-12-12 tripped first after the ready flip, and `merge-pr` already enforces the check fail-closed there).

## Consequences

A draft PR whose head trips the ADR tripwire gets `resolve_adr_tripwire` before a `draft_gate` round starts, so reviewers read a head that already carries its decision record (or the operator's waiver line) instead of a head that must change again. The cost is about 15 changed code lines, 30 test lines, and one extra hand-back per hit — against a round spent reviewing a head that must change, a rare case (1 of 282 merges since 2026-12-12 is known to have run a draft round on a head that still needed its record). `merge-pr`'s fail-closed `adr_tripwire` precondition is unchanged.

Rollback: `git revert` of the slice PR restores the advisory-until-clean-evidence route; no state migrates.
