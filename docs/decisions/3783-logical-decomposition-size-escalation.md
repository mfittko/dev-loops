# 3783. Logical decomposition replaces numeric split rules, and every size crossing escalates

## Status

Accepted, 2026-12-11 ([issue 3783](https://github.com/mfittko/dev-loops/issues/3783)).

Amends [ADR 0154](./0154-pr-create-refuses-oversize-before-creation.md), [ADR 0293](./0293-spike-pr-skips-the-pre-creation-size-refusal.md), [ADR 3210](./3210-stand-in-delivery-path-tier-and-t3-thresholds.md), [ADR 0263](./0263-runtime-pin-size-accounting.md) and [ADR 0212](./0212-lightweight-startup-uses-shared-light-mode-cap.md) and [ADR 0281](./0281-regrill-on-spec-change.md) for the rule that every counted comment forces a re-grill. Every other decision of these records stays in force. Removing the waiver flags follows ADR 0015 (no bypass flags on helper CLIs).

## Context

Numeric size limits drove planning and refusals: a split assessment above `softLoc`, a mandatory split at `waiverLoc`, a merge assessment under `minLoc`, `pr create` refusing at `waiverLoc`, and a `--waive-size-budget` flag at the ready flip. They forced splits and merges with no logical seam, and they produced operator questions that the merge approval already answers. The line count is a review-load signal, not a boundary of independently verifiable work.

Source: [issue 3783](https://github.com/mfittko/dev-loops/issues/3783), slice A.

## Decision

1. A phase is the smallest coherent change that can be reviewed and verified against an observable outcome. `PLAN-SIZE-BAND` states this logical decomposition policy. Size alone never forces a split or a merge. The size forecast and its `files=` list are optional. `validatePhaseSizeEstimate` keeps `invalid_size_estimate_loc` and `invalid_size_estimate_tier` for a present estimate and treats a missing one as unknown. `loop spec-lint` keeps `size_forecast_malformed` only.
2. `gate size-budget` reports one `escalate` path. Crossing `softLoc`, `waiverLoc`, `absoluteHardLoc` or `t1.sliceHardLoc` adds a reason line on it. A substantially unclassified diff takes the same path with a `size unavailable` reason that names the unmeasured paths (amends ADR 0263: a warning where it was a refusal; the path-list rule stays). Config errors, an ambiguous diff, a missing full diff and a t1 or t3 pattern that drops to zero stay `block`. The `--waived` and `--approved-by` inputs and `waivable` are removed. The `waiver` output object stays with both fields false until a later slice removes it.
3. `pr create` has no size refusal (amends ADR 0154) and no spike exemption is needed for one (amends ADR 0293). Its `{adrTripwire,sizeBudget}` line is the one pre-PR size surface. `pr ready-for-review`, `restore-ready` and the raw `gh pr ready` guard refuse a `block` only. `--waive-size-budget`, `--reason` and `--approved-by` are removed and fail through the unknown-argument path before any GitHub write.
4. Gate coordination drops `resolve_size_budget`. A size `block` gives `report_blocked` with the evidence reason.
5. An `escalate` outcome needs a fresh head-pinned operator approval at merge (`MERGE-ASK-APPROVAL`). A standing authorization does not satisfy it. A size-unavailable `escalate` keeps lightweight startup ineligible, because the lightweight eligibility test is now `outcome !== "pass"` (amends ADR 0212).
6. `LOCAL-DEV-SIZE-STOP` is a growth stop with no LOC number: the developer stops and hands back when the change touches files outside the planned phase or delivers outcomes beyond it. `PRE-PR-SIZE-CHECK` drops the developer's size run.
7. The stand-in gate plan reads the class of each slice from `Class per slice` alone, and the `Size per class` field leaves the required list (amends ADR 3210).
8. `gates.size.planningBand.minLoc` still loads and its description says it has no effect.
9. Slice B1: `comment-issue.mjs` prepends the loop comment marker unless the first non-empty line already opens with a dev-loops marker or is the grill results heading. The detector `detectSpecChangedSinceGrill` is unchanged and already exempts the marker. This amends the ADR 0281 consequence that every counted comment, including a milestone-move note, forces a re-grill, for comments posted through `comment-issue.mjs`. A comment a human types and a body edit still count.

## Rejected alternatives

- A new approval at `pr create`: no PR exists yet, so no head-pinned comment can carry it.
- A second approval at the ready flip: one more operator stop per large PR before the evidence is complete. The operator chose merge-only approval on 2026-12-11.
- A new `unavailable` outcome value: every consumer would need a new branch. `escalate` already gives full fan-out, lightweight ineligibility and a fresh merge approval.

## Consequences

A coherent change of any size passes planning, `pr create` and the ready flip, and merges only with a fresh head-pinned operator approval. The operator sees the gate evidence before approving and can ask for a smaller phase. A gate deferral or follow-up note appended to an issue through `comment-issue.mjs` no longer sends that issue back to the grill, and the release retro decides to file, fold or drop it. Later slices of issue 3783 extend this record.
