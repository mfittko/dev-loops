# 3351. A new ADR takes its issue number as the filename prefix

## Status

Accepted — 2026-11-30 ([issue 3351](https://github.com/mfittko/dev-loops/issues/3351)).

## Context

`ADR-PATH-NUMBERING` asked for the highest existing record number plus one. Concurrent PRs picked the same number. `merge-pr` then refused at merge time (`adr_number_collision`), and the author renumbered the record. The renumber also needed a validator exemption (`isCollisionRepairRename`) and a work-order rule (`adrCandidateRevalidation`).

## Decision

A new ADR takes its issue number as the four-digit filename prefix. When no issue exists, or another record already uses that number, it takes the PR number. Issue and PR numbers are unique, so concurrent PRs of different issues do not collide.

The merge-time `adr_number_collision` check, `findAdrNumberCollisions`, `isCollisionRepairRename` and `adrCandidateRevalidation` are deleted. `test:docs` still rejects a duplicate prefix inside the tree. This record amends no ADR.

Rejected alternatives: a reservation command or lock file (new state, and it fails across machines), scanning open PR branches in the validator (a network read in a docs validator, and the race stays), and keeping the merge-time check as a backstop (the in-tree check on the base-integrated head already fails a duplicate in CI).

## Consequences

Record numbers are no longer dense or ordered by creation. Merge-time ADR numbering needs no tip read and no renumbering step. Two PRs of one issue that each add a record can still pick the same number. `test:docs` fails the second on its base-integrated head, and that PR renames its record to its PR number.
