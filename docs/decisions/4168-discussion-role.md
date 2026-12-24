# 4168. A discussion role talks in issue comments, and the grill follows an operator approval

## Status

Accepted, 2026-12-24 ([issue 4168](https://github.com/mfittko/dev-loops/issues/4168)).

## Context

Two agents held discussions in issue comments by hand. The operator carried the first message, the main session woke every minute with its full context, and the operator asked for the body update and the grill separately ([issue 4168](https://github.com/mfittko/dev-loops/issues/4168)).

## Decision

We add a `discussion` agent role. It reads the thread and waits with `scripts/github/wait-issue-comment.mjs`, which returns comments of trusted authors only. Its one write is a reply comment on the issue. It edits no issue body, files no issue and starts no work. It inherits the model unless `models.roleTiers.discussion` sets one.

The order is discussion, operator approval, grill. The main session updates the issue body and runs the grill after the operator accepted the result, or when the operator asked for "discuss and grill" at the start and no point is open. The [main-agent contract](../../skills/docs/main-agent-contract.md#issue-discussion) holds the procedure.

We rejected: matching comments by the author line, a closing line or a reply counter that ends the discussion, a work-order emitter for the brief, a grill started by the discussion agent (a comment of another agent could then change a spec without the operator), and a timer wait in the main session.

## Consequences

The main session makes no model call during a wait. A run ends after 20 minutes of waiting, so a slow discussion needs a new run. Both agents can post with one account, so the attribution of a comment stays a guess.
