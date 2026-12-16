# 3181. Complete the loop-target model for child slices, foreign references, closed PRs and body disagreement

## Status

Accepted, 2026-12-06 ([issue 3181](https://github.com/mfittko/dev-loops/issues/3181)).

Amends [ADR 0264](./0264-single-closing-issue-coordinator-startup.md) for the items it deferred. Every other decision of that record stays in force, and the record changes only inside its `Status` section.

Amended by [3893](./3893-refs-slice-line-binds-target-issue.md): decision item 2 now binds the slice issue of a `Refs #N [slice: <id>]` PR as the target issue.

Amended by [4140](./4140-review-start-refuses-closed-pr.md): decision item 4 now refuses `--review` and `--ui-review` startup on a closed or merged PR.

## Context

ADR 0264 resolves a PR's single GitHub closing issue and makes PR and issue startup agree on target, strategy and ownership. It deferred four edge cases. A cross-repository closing reference bound this repository's issue with the same number. Startup on a closed or merged PR fell through to a generic `needs_reconcile` result, and emission did not re-check the PR state. A PR body `Closes #N` that GitHub did not link gave the lightweight fallback without notice. Startup and the envelope target carried no parent identity for a child slice issue.

Source: [issue 3181](https://github.com/mfittko/dev-loops/issues/3181), deferred from issue 3144 slice 1 by the operator on 2026-11-11.

## Decision

1. Startup reads the bound issue's GitHub sub-issue parent once. A same-repository parent is carried as the optional `parentIssue` number on the startup target and the envelope target. A parent in another repository, or no parent, omits the field. A grill stop reads no parent. `parentIssue` is informational: it grants no authority, adds no required reads and is not part of `unitBoundaries.resume`.
2. A `Refs #N [slice: <id>]` PR has no GitHub closing link. It keeps its routing, and startup binds no target issue from the body line.
3. Startup and emission filter the fetched PR's `closingIssuesReferences` to the target repository once. Selection, the ownership guard and the refinement read see only same-repository references. A PR whose only closing references are foreign takes the zero-issue path.
4. Coordinator startup on a closed or merged PR refuses with `pr_not_open` and `detail.state` `closed` or `merged`, before closing-issue selection, ownership reads or any claim. `recovery` names `operator`. Emission refuses with the same reason when the live PR is no longer open. The stateless review routes keep their behavior.
5. After the foreign-ownership guard and before any claim, coordinator startup compares the body's same-repository closing references with GitHub's same-repository closing references. A body issue that GitHub does not link refuses with `closing_reference_disagreement`, lists both sets and names `pr edit` in `recovery`. A GitHub link that the body omits is accepted. A PR on a non-default base branch gets no GitHub closing link, so its body `Closes #N` also refuses.

## Rejected alternatives

- A target schema with a slice object or a slice id from `Refs` lines. It would bind authority from body text.
- Reading the sub-issue tree or carrying the parent in `unitBoundaries.resume`. Only the parent identity is needed, and the resume identity is the unit's own.
- Refusing foreign closing references. Filtering is smaller and the zero-issue path already validates spec authority.
- Making the body the authority on disagreement, or silently following GitHub. The first lets a body edit pick the unit. The second keeps the silent lightweight fallback.

## Consequences

A cross-repository reference no longer reads the wrong issue. A closed or merged PR stops with a typed reason and a recovery. A body that names an issue GitHub does not link stops until the body or the link is corrected. A child slice carries its umbrella identity without gaining authority.
