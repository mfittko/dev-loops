# 4122. The last slice PR closes its issue and merge-pr files a deferral follow-up issue

## Status

Accepted, 2026-12-15 ([issue 4122](https://github.com/mfittko/dev-loops/issues/4122)).

Amended by [ADR 4242](./4242-merge-pr-follow-up-skips-operator-rejected-findings.md) for decision 4 (the follow-up step skips a finding that the operator rejected in the focus file passed to `merge-pr`).

Amended by [ADR 4137](./4137-merge-pr-follow-up-skips-resolved-deferrals.md) for decision 4 (the follow-up step skips a finding that a trusted `deferral-resolved` comment on the closing issue names).

Amended by [ADR 4362](./4362-merge-pr-records-deferrals-on-the-release-issue.md) for decisions 4 and 6 (the step posts on the milestone's release issue and files no issue; the failure recovery). ADR 4362 also ends the narrowing named below.

Amends [ADR 3892](./3892-gate-deferral-releases-closing-reference.md) for decision 3 (the release) and decision 5 (`deferral_target_closing`) only. Every other decision of ADR 3892 stays in force. [ADR 3893](./3893-refs-slice-line-binds-target-issue.md) and [ADR 0257](./0257-body-reading-set-from-angle-config-and-sticky-baseline.md) stay in force.

Narrows [ADR 0092](./0092-gate-tools-comment-only-blocker-only-filing.md) and `MAIN-AGENT-FILING-BLOCKER-ONLY`: the `merge-pr` post-merge follow-up issue of a last slice is the one exception to their rule that no tool files an issue for a deferred finding.

## Context

ADR 3892 releases the closing reference when a lifecycle gate defers a finding to the PR's linked issue. The gate rewrites `Closes #N` to `Refs #N [slice: pr-<PR>]`, and `merge-pr` refuses `deferral_target_closing` while a closing issue holds a deferral comment from the PR. The last PR of an issue can therefore never close that issue once a gate defers a finding to it. After the merge nothing moves the issue. It stays open and In Progress with no remaining work. Issues 4085 and 3950 ended this way on 2026-12-15.

## Decision

1. A PR is the last slice of issue N when it closes issue N (through the body or a manual link) and no Non-goals reopen line in its PR body names N. `prBodyReopensIssue` in `scripts/loop/_slice-linkage.mjs` detects the reopen line through `reopenIssueNumbers` (`SPEC-SLICE-PR-KEEPS-CLOSING-REF`). A `Refs #N [slice: <id>]` line alone does not make a non-last slice. The gate and `merge-pr` share it.
2. The gate still posts and rereads the deferral comment on issue N. For a last slice it then writes no PR body, keeps the closing reference, and returns `closingRelationship` with `released: false`, the last-slice reason and `recovery: null`. A PR body with a reopen line naming N is released as ADR 3892 decision 3 says.
3. `deferral_target_closing` refuses, also under `--check`, only while closing issue N holds a trusted deferral comment from this PR and the PR body has a reopen line naming N. That is a non-last slice whose body got its closing reference back after the release. The recovery text is unchanged.
4. After a confirmed merge, the `deferralFollowUp` post-merge step of `merge-pr` files one follow-up issue. It reads the comments on the closing issue N that holds a trusted deferral comment from this PR. It takes every trusted `<!-- dev-loops:deferred-summary -->` bullet, from any source PR, posted after the newest trusted `<!-- dev-loops:deferral-follow-up-link -->` comment, deduplicated by fingerprint. The issue is assigned to `@me`, gets the next open milestone (the open milestone whose version sorts directly after the milestone of issue N; none when N has none or no later one is open), and a Backlog board item through `enqueueBoardItem`. A board failure is reported and does not fail the step. The step then posts the link comment on N, and the merge closes N.
5. The step skips with a reason when no bullet remains. A reopened issue that closes again therefore files no duplicate, because its earlier deferral comments predate the link comment.
6. A step failure keeps `ok` and `merged` true and reports `ok: false` with the manual `recovery`. A failure after the create keeps the follow-up issue, whose body names N and the PR. `merge-pr` refuses a merged PR, so the step runs once per merge.

## Rejected alternatives

- Move the issue to On hold after the merge. The issue stays open until someone triages it.
- Close the issue and keep only the comment. Deferrals on closed issues are easy to lose.
- Detect the last slice from the Active slice or the matrix Slice column. No persisted state records which slices merged.
- File the follow-up at gate time. The gate cannot know that the merge happens, and an abandoned PR would leave an orphan issue.
- Copy only this PR's deferral comments. Deferrals from earlier slice PRs on N would be stranded when N closes.

## Consequences

A last slice PR makes no release edit, so no body-reading rerun follows from it (ADR 0257). A non-last slice is released and reruns as before. The deferral comment on issue N stays the durable record, and its second line ("no issue is created for a deferred finding") stays true per finding. The follow-up issue holds all deferred findings of one merge. Deferrals posted by earlier slices move only when the last slice PR itself holds a deferral comment on N (known limit).
