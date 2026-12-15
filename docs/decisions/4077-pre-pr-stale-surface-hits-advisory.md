# 4077. Stale-surface hits are advisory input to the pre-PR record

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r44).

Amends [ADR 0159](./0159-pre-pr-review-runs-stale-surface-sweep.md): the record writer no longer refuses on unaddressed hits. Amends [ADR 0141](./0141-delta-review-changed-line-lens-and-stale-surface-check.md): the stale-surface check it introduced no longer blocks any record.

## Context

The pre-PR record writer refused with `pre_pr_stale_surface_unaddressed` while a stale-surface hit was neither fixed nor skipped with a reason in `--skips-file`. The reviewer already receives the hits through `loop pre-pr-review --scan`. The skip file added a second disposition step for a signal that is often a false positive (a removed sentence quoted in a changelog or an ADR).

Observed in the v1.1.0 combined retro of issue 3753. Observed: 21 skips on PR 3887 (retro record L232). Estimate, not measured: most skip reasons restated that the hit was historical text.

## Decision

1. `loop pre-pr-review` record mode still rescans `base...HEAD` and still fails closed on a git error or an empty scan range. It accepts a record with unaddressed hits and no longer takes `--skips-file`.
2. The developer still passes `staleSurfaceHits`, `staleSurfaceTruncated` and `truncatedNeedles` from `--scan` to the reviewer as advisory input. The reviewer judges each hit.
3. `pre_pr_stale_surface_unaddressed` and the `stale-surface-hits-truncated` skip no longer exist in the record writer.

Protections that remain: the reviewer reads the hits, the draft gate stays the authority for review evidence (`PRE-PR-NOT-GATE-EVIDENCE`), and the PR body versus issue comparison still appears in the scan.

## Consequences

A hit no longer blocks the first push. A real stale copy shows up in the reviewer verdict or in the draft gate.

Rollback: `git revert` of the slice PR. Trigger: a v1.2.0 combined-retro finding that a stale copy reached a merged PR because a hit was not acted on.
