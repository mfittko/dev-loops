# 4162. A review follow-up round follows only a round that was posted

## Status

Accepted, 2026-12-17 ([issue 4162](https://github.com/mfittko/dev-loops/issues/4162)).

Amends [ADR 2149](./2149-review-gate-follow-up-round.md) for decision items 1, 3 and 4. Every other decision of that record stays in force.

Amended by [4167](./4167-review-ledger-marker-binds-posted-review.md): a posted review names its ledger (item 1), and the text limits count code points, with 320 for a carried summary (item 5).

## Context

ADR 2149 item 1 takes the latest closed `review` ledger of another head as the previous round. A ledger closes when the judge finishes, before the review is posted. When the head moves before the post, the round at the new head follows a round that the author never saw. It reviews only the change since that round and lists the unseen findings as `not_addressed` earlier items, without inline comments. A consumer reported 56 findings of a stale round (10 medium) that reached the author as one inline finding and 55 earlier items.

The earlier-item list had two smaller problems. `oneLineSummary` cut each text at 160 characters in the middle of a word, and the posted review showed the raw status `not_addressed` to a human author.

## Decision

1. A closed `review` ledger counts as posted when the authenticated user holds a submitted review on the PR with the `dev-loops:gate-findings-review review <head> round=<n>` marker of the ledger head, and its `submitted_at` is not earlier than the `loggedAt` of the ledger. A pending draft, a review of another user and a post that predates the ledger do not count. Only the newest closed ledger of a head can count: when a head holds a later ledger, the older ledger of that head is superseded and never counts as posted.
2. The previous round of item 1 of ADR 2149 is the latest closed `review` ledger of another head that was posted, where that ledger is the newest of its head. The follow-up decision and the earlier items both read this one result.
3. When closed ledgers of another head exist and none was posted, the round is a full round with `scope.fullRoundReason: "prior_round_not_posted"` and no earlier item from an unposted ledger. The reasons `explicit_angles`, `verify_pre_approval` and `no_diff_source` keep precedence.
4. The context builder reads the reviews and the login only on the `review` gate, and only when a closed ledger of another head exists. A failed read stops the build before it writes an artifact, with a rerun as the recovery.
5. An earlier item text longer than 160 characters is cut at a word boundary and ends with "…", so it holds at most 160 characters. The posted review shows the status of an earlier item as "addressed", "still open" or "not checked" for every author. The ledger and the JSON output keep the raw values.

Rejected: a `posted` field in the ledger (a draft that the operator submits on the GitHub page would not set it, so the field and GitHub could differ); a full round whenever the latest ledger was not posted, also when an earlier one was (it costs a full set of reviewers although the change since a posted round at a different head already holds everything the author has not seen reviewed); posting the stale round first (a review at a head that is no longer current is a non-goal); status words only for a human author (it needs a condition and keeps the raw words in the posts that use the mechanical format).

## Consequences

A repeat round costs two GitHub reads, and a round after an unposted one follows the latest posted round of another head, and runs in full when none exists. The findings of an unposted round stay in its ledger and reach the author only through a new round that reviews the change again. The `prior-dispositions` read of ADR 0109 is unchanged.

Known limits read a posted round as not posted, which makes the next round follow an earlier posted round of another head, or run in full when none exists, and loses no finding, because an older ledger of the same head never counts and the round does not follow that head. An in-place update of a submitted review keeps its original `submitted_at`, so a ledger logged after that time reads as not posted. The `loggedAt` of a ledger is the local clock and `submitted_at` is the GitHub clock, so a local clock ahead of GitHub can read a posted round as not posted. With the local clock behind GitHub, a second unposted round at the same head can read as posted, which is rare.

Threads of the authenticated user's own pending (unsubmitted) review never become earlier items, because the author has not seen them.
