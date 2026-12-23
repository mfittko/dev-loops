# 4167. A posted review names the ledger it was rendered from

## Status

Accepted, 2026-12-22 ([issue 4167](https://github.com/mfittko/dev-loops/issues/4167)).

Amends [ADR 4162](./4162-review-follow-up-follows-a-posted-round.md) for decision items 1 and 5. Every other decision of that record stays in force.

Amended by [4307](./4307-poster-replaces-an-older-round-pending-draft.md): the poster replaces a pending draft of an older round (rejected list).

## Context

ADR 4162 item 1 binds a submitted review to a head and a time. It does not bind the review to the ledger whose findings the review holds. Round 1 can post a pending draft, round 2 can close its ledger at the same head, and `--submit pending` leaves the round 1 draft in place. When the operator then submits that draft, the round 2 ledger reads as posted although the author never saw its findings.

Item 5 counted UTF-16 units, so a cut could split a character. A carried summary had no length limit.

## Decision

1. On the `review` gate, a body rendered from a ledger whose `loggedAt` is a string that matches `^[0-9T:.+\-Z]+$` carries `<!-- dev-loops:review-ledger <loggedAt> -->` on the line directly after the `dev-loops:gate-findings-review` header marker. A review counts for a ledger only when it also carries that line, at that position, with the exact `loggedAt` of the ledger. The head match and the `submitted_at` condition of ADR 4162 item 1 stay.
2. The limits of ADR 4162 item 5 count Unicode code points. The word-boundary cut and the "…" ending stay.
3. A carried earlier item holds at most 320 code points: 160 for the text and 160 for the location prefix. Every carried summary is flattened to one line without HTML comments. A flat summary of at most 320 code points stays unchanged, and a longer one is cut like other earlier item texts.

The 320 limit assumes a repository path of up to about 155 code points, since the prefix adds a colon, a line number and ": ". The cut is idempotent at 320: its result for a flat text holds at most 320 code points, so a second carry returns it unchanged.

Rejected:

- Matching the `round=<n>` value of the header marker: the number counts distinct reviewed heads, so two rounds at one head usually share it.
- The ledger value inside the header marker: three readers anchor on `round=<n> -->`, and a separate line is additive.
- Replacing the stale pending draft in the poster: it restructures the pending path and misses a draft that the operator submits on the GitHub page.
- Dropping the `submitted_at` condition: a body-only update of a submitted review would then count with no check of its inline comments.
- A 160 limit for a carried summary: a located item would lose text at its first carry.
- A location field in `priorItems`: a ledger schema change for a bound that one limit value gives.
- Grapheme-cluster cuts with `Intl.Segmenter`: code points already remove the lone surrogate.

## Consequences

After the upgrade, each open PR runs one full `review` round, because its last posted review has no marker line and counts for no ledger. There is no compatibility fallback. Every new miss reads a posted round as not posted, which is the safe direction of ADR 4162.
