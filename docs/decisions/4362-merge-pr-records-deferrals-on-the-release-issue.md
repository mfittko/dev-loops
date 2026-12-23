# 4362. merge-pr records last-slice deferrals on the release issue

## Status

Accepted, 2026-12-23 ([issue 4362](https://github.com/mfittko/dev-loops/issues/4362)).

Amends [ADR 4122](./4122-last-slice-pr-closes-and-files-deferral-follow-up.md) for decisions 4 and 6 only: where the follow-up step posts and what it reports on failure. It ends the narrowing that ADR 4122 placed on [ADR 0092](./0092-gate-tools-comment-only-blocker-only-filing.md) and `MAIN-AGENT-FILING-BLOCKER-ONLY`. [ADR 4242](./4242-merge-pr-follow-up-skips-operator-rejected-findings.md) (amended by [ADR 4271](./4271-merge-check-honors-operator-rejected-act-items.md)) and [ADR 4137](./4137-merge-pr-follow-up-skips-resolved-deferrals.md) stay in force. Every other decision of ADR 4122 stays in force.

Amends [ADR 4137](./4137-merge-pr-follow-up-skips-resolved-deferrals.md) for one Consequences recovery: "close that follow-up issue as not planned" becomes dropping the bullet in the combined release retrospective.

## Context

The follow-up step filed one issue for each last-slice merge with deferrals. On 2026-12-21 and 2026-12-22 this produced 11 issues, most with one low finding. Filing at merge time skips the combined release retrospective, which decides whether to file, fold or drop a follow-up. The operator decided on 2026-12-22 that the merge wrapper files no follow-up issue.

## Decision

1. The `deferralFollowUp` step posts one comment on the release issue of the closing issue's milestone. The comment opens with `<!-- dev-loops:deferral-follow-up -->` and lists each remaining bullet, deduplicated by fingerprint, with its source PR and closing issue. The step files no issue and no board item.
2. The release issue is the one open issue, not a pull request, in that milestone whose title is exactly `Release <milestone title>`. With no milestone, no match or more than one match, the step skips with a manual `recovery` and keeps `ok` and `merged` true.
3. The link comment on the closing issue points to the release-issue comment. It keeps its marker and ends the bullet window as before.
4. A failure before the release-issue comment reports `ok: false` with the manual `comment-issue.mjs` recovery. A failure after it keeps the comment and names it in `recovery`.
5. The combined release retrospective (`RELEASE-COMBINED-RETRO`) reads these comments, asks the operator before it files an issue, and files at most one deferred-findings issue per milestone.

## Rejected alternatives

- File the issue into the next milestone with a retro label. The operator decided that no issue is filed at merge time.
- Find the release issue by a config key or label. Neither exists, and every release issue already uses the title.
- Search GitHub by title. Search is fuzzy and eventually consistent.
- Edit one rolling comment on the release issue. Two merges can race on a read-modify-write.

## Consequences

One merge adds one append-only comment. A closing issue without a resolvable release issue keeps its bullets on the issue, where the combined retro already reads them.
