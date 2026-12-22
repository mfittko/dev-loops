# 0197. The closure round survives a base-only merge

## Status

Accepted — 2026-10-26 ([issue 2937](https://github.com/mfittko/dev-loops/issues/2937) S4b)

Amended by [ADR 0208](./0208-draft-cap-round-fixed-goes-ready.md).

Amends [ADR 0191](./0191-past-cap-judge-disposition-of-a-medium-is-final.md) for the count of a head that only merges the PR base after the cap round and for the diff of the closure round. All other decisions of ADR 0191 are unchanged. The record of ADR 0191 stays unedited.

Amended by [ADR 0298](./0298-clean-overlapping-merge-is-not-base-only.md): `isBaseOnlyMergeSince` carries a merge that resolves a PR-own file to the merged base version when the head holds that file byte-identical to `fromHead` (an identical change on both parents). The refusal for a PR-own file resolved to the base version otherwise stays in force.

Note, [issue 3668](https://github.com/mfittko/dev-loops/issues/3668) ([PR 3675](https://github.com/mfittko/dev-loops/pull/3675)): the closure round diff starts at the tree of `fromHead` merged with the base, so a base merge since `fromHead` adds no hunk to the PR-own files. A conflicted or failed merge-tree keeps `fromHead` as the start.

Amended by [ADR 3749](./3749-contract-drift-since-v1012.md): the closure round diffs from `fromHead` merged with the current base (`closureDeltaFrom`), the merged-base ceiling is gone, and a clean overlapping merge routes to the base-merge route, which reviews the full PR diff.

Amended by [ADR 4202](./4202-a-posted-clean-verdict-makes-a-closed-round-clean.md): the clean-round test of the base-merge closure round also reads the posted verdict.

## Context

On PR 2944, the `draft_gate` cap round 4 at `e869fb2f8f8ac9c425bd703ea4bbe8aa0e158623` held 2 medium and 3 low act items with judge-specified remedies. The branch then merged `origin/main` (head `1da7a33`, empty PR-own delta). The merged head has no ledger, so `countCompletedRounds` counted it as round 5, and `emit-fixer-work-order.mjs` refused the cap-round act list with `round_cap_reached`. The closure round diffed from `fromHead` and held the content of `main` and none of the PR's own files, so the gate coordinator stopped with `closure_delta_excludes_pr_content`.

## Decision

- Base-only merge. A head whose commits after the cap-round head are all merges (apart from commits already on `origin/<base>`) and whose main-relative PR-own delta since that head is empty is a base-only merge. The check reuses `captureMainRelativeChangedFilesSince` (`scripts/lib/git-delta.mjs`), the classifier of the carry-forward rule, through `isBaseOnlyMergeSince`. The check compares against the merged base point `merge-base(head, origin/<base>)`, not the moving base tip, and refuses a merge that resolves a PR-own file to the base version. The classifier now keeps an incremental file that the merged base did not touch, even when its head content equals the base, so a PR-side revert or delete toward the base counts as PR-own, in the carry-forward rule as well.
- Count. A base-only merge neither counts as a round nor consumes the closure round. `emit-fixer-work-order.mjs` treats such a head, which has no ledger of its own, as the cap round: it reads the cap-round ledger and the posted verdict at the cap-round head, and emits the closure fixer order at the current head. When the PR-own patch changed since the cap-round head, or the base cannot be resolved, every `round_cap_reached` refusal stays.
- Closure diff. The closure round diffs from `fromHead` and restricts the diff, the changed files and the adjacent code to the PR-own files since `fromHead`, so the content of a merged base is excluded. When the PR-own delta since `fromHead` is empty, or cannot be proven, `write-gate-context.mjs` refuses with `closure_delta_no_pr_own_change` and writes no artifact, so the round never composes `clean`.

## Consequences

A PR at the cap round that merges its base can continue through the fixer pass and the closure round without an operator line. A PR that changed its own patch after the cap round is still counted by its ledgers. A closure round over a base-only merge refuses with a typed code in place of an unreviewable bundle.

Known ceilings. `isBaseOnlyMergeSince` returns false when a merge discards a PR-own file by resolving it to the merged base version. It fails closed and keeps `round_cap_reached`. An overlapping file in the closure diff may still carry merged base hunks. A rename source is not in the closure pathspec.

The size budget and the GATE-EXEC-PROPORTIONALITY floors still read the full `fromHead...HEAD` range. A large base merge can trip them. They fail closed.

A conflict-free base merge is rejected as base-only when main and the PR edit different hunks of the same file. The base-only check works at file level, not hunk level. It fails closed and keeps `round_cap_reached`.
