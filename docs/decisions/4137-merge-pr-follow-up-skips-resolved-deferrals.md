# 4137. The merge-pr deferral follow-up skips findings that a trusted record marks resolved

## Status

Accepted, 2026-12-20 ([issue 4137](https://github.com/mfittko/dev-loops/issues/4137)).

Amends [ADR 4122](./4122-last-slice-pr-closes-and-files-deferral-follow-up.md) for decision 4 only: the bullets the follow-up step takes. [ADR 4242](./4242-merge-pr-follow-up-skips-operator-rejected-findings.md) stays in force. Every other decision of ADR 4122 stays in force.

Amended by [ADR 4362](./4362-merge-pr-records-deferrals-on-the-release-issue.md): the Consequences recovery for a late record is to drop the bullet in the combined release retrospective.

## Context

A gate finding that was deferred and then fixed before the merge stays listed as deferred. The follow-up step copies it into the follow-up issue as open work. The operator focus file of ADR 4242 is local to one PR's session and has no decision for a fixed finding, so a later closing slice PR files the bullet again. Matching later findings by fingerprint fails too: PR 4111 raised the same gap under new fingerprints.

## Decision

1. A trusted comment on the closing issue records resolved deferrals. Its first line is `<!-- dev-loops:deferral-resolved -->`. Each bullet has the deferral bullet form `` - `<16 hex fingerprint>` <text> ``, and links the evidence of the resolution.
2. The orchestrator writes the record with `dev-loops-run --repo-root <checkout> scripts/github/comment-issue.mjs --repo <owner/name> --issue <N> --body-file <path>`, where `<N>` is the closing issue. It writes only after the operator confirms that the finding is resolved, and at the latest before the merge of the last slice PR. The record is append-only. Only the operator removes a record, by deleting its comment.
3. The step reads these comments from the same trusted, windowed set as the deferral bullets: trusted, and newer than the newest trusted follow-up link comment. It drops each bullet whose fingerprint a record names. It does not check the evidence link, because the operator-confirmed trusted writer is the gate. A repeated fingerprint changes nothing.
4. When resolved records, alone or with operator rejects, empty the list, the step files no issue, posts no link comment and skips with the reason `every remaining deferred finding on issue <N> is resolved or rejected by the operator`. When only operator rejects empty the list, the ADR 4242 reason stays.

## Rejected alternatives

- A `resolved:` focus-file decision. It stays local to one PR's session, so a later slice PR files the bullet again.
- A `reject:` focus decision. It mislabels a fixed finding as invalid and has the same locality gap.
- Text-similarity matching. It can drop a finding that is still open.
- Dropping every deferral after a clean final round. A clean verdict does not resolve deferred findings.
- Editing or deleting the deferral comment. It removes the history.

## Consequences

When the orchestrator stops between the operator confirmation and the post, or posts the record after the merge, the bullet is filed. The recovery is to close that follow-up issue as not planned. A record posted in error is recovered by the operator deleting that comment before the last slice PR merges.
