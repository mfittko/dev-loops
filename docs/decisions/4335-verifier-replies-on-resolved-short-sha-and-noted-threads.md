# 4335. The fixer verifier replies on resolved short-SHA and noted threads

## Status

Accepted — 2026-12-22. Amends [0233](0233-fixer-work-order-from-review-body.md) for the Full-SHA rule.

## Context

The Full-SHA rule of ADR 0233 refuses a resolved thread whose trusted replies cite only a short SHA with the failed step `resolved_short_sha_reply`. The remedy is a manual unresolve and a second verifier run. A resolved thread with a `replyNote` and no composed reply has the same remedy under a second failed step. Since issue 3291, the verifier can post on a resolved thread without resolving it again.

## Decision

- On a resolved thread whose trusted replies cite only a short SHA, the evaluator reports `reply_missing`. The verifier posts the full-SHA reply and skips the resolve call.
- A resolved noted thread without its composed reply reports `reply_missing`, and the verifier posts that reply the same way.
- Both former failed steps and their unresolve remedy are removed.
- The fixer still writes the full 40-character SHA in every thread reply, and the handoff normalizer still rejects a short `fixingCommitSha`.

## Consequences

A resolved thread with a short-SHA reply ends with two replies: the earlier one and the verifier's full-SHA reply. If GitHub refuses the reply, the report stays incomplete with the action error, and a manual unresolve plus a verifier re-run still works.
