# 3300. The operator decides a Copilot body finding through the question tool

## Status

Accepted, 2026-12-24 ([issue 3300](https://github.com/mfittko/dev-loops/issues/3300), slice `ask`).

Amends [ADR 0295](./0295-operator-decision-recorder.md) (as amended by [ADR 4190](./4190-operator-light-track-grant-lifts-the-light-mode-threshold.md)): the recorder gets no `approve-merge`, `adr-allow` or `copilot-disposition` kind, and the plan for slices 2 to 4 is dropped.

Amends [ADR 0315](./0315-ask-dialog-merge-approval-record.md): the ask hook handles a fourth question kind, which posts a comment and writes no record.

Amends [ADR 0258](./0258-operator-owned-line-registry.md) (decision 5): the gate surface writers also wrap a bare `release v<digit>` run (item 6).

## Context

A `high` Copilot body finding that the operator decides without a fix needed a hand-posted `operator` marker. That was the last manual operator step. The other steps the recorder plan covered are closed: the merge approval question (ADR 0315) posts `approve merge`, and ADR 3782 made a decision record the agent recovery for the ADR tripwire. Lanes also wrote the operator focus file with no operator decision behind it, and the orchestrator labeled its own call as an operator decision.

## Decision

1. The question is `Approve Copilot body disposition for <owner/name> PR #<n> review <review-id> at head <40-hex>?`, with the options `Yes` (description `Record the operator disposition`) and `No` (description `Do not record`), single select, no other option field. `<review-id>` is a GraphQL review node id (`PRR_...`). Only a question equal to the template and the answer exactly `Yes` count.
2. On that `Yes` the PostToolUse ask hook posts one PR comment: a visible line that names the review and head, then the `operator` marker line. It writes no signed record, because no reader verifies one. A near-miss question posts nothing and the hook replies with the template. A failed post names the recovery: ask the question again.
3. The PreToolUse answers guard denies a pre-filled `answers` map next to the question.
4. `resolveCopilotBodyDisposition` is unchanged. `copilotBodyDispositionRequired` gains `question` beside `markerLine`; it is null when `reviewId` is null.
5. An operator decision is the operator's answer to the question tool or the operator's own message in the session. The orchestrator never presents its own call as one. A remedy-changing decision goes into the focus file and is recorded through `decision record`. A lane, coordinator or worker hands a needed decision back. This rule is guidance only (`PURPOSE-GUIDANCE-FIRST`).
6. `wrapOperatorOwnedPhrases` also wraps a bare `release v<digit>` run, so reviewer text such as `` approve `x` release v1.2.3 `` no longer stalls a gate post. Two limits are accepted. The wrap also applies to suggested code in `scripts/github/_gate-finding-surface.mjs`: a suggestion that contains `release v<digit>` loses its suggestion block, and fenced code shows backticks. `release 1.2.3` without `v` is not wrapped, although the reader accepts `approve release 1.2.3`.

The dropped recorder kinds `approve-merge`, `adr-allow` and `copilot-disposition` get the unknown-kind refusal. The recorder slice of issue 3300 delivers that change.

Pi and Codex have no ask hook. Under them the operator posts the marker by hand.

## Rejected alternatives

- A recorder kind `copilot-disposition`. The recorder rests on an answer file it cannot authenticate, and ADR 0344 requires a gate reader of a recorder record to authenticate it. The ask hook reads the harness answer directly.
- A signed record verified by the resolver. No reader needs it, and it changes what the Copilot gate checks.
- Deleting the `operator` form. A `high` finding would then always need a fix.
- A provenance field in the focus file. Every reader would have to authenticate the decision record.

## Consequences

The hook trusts `tool_response.answers` as the operator's answer (ADR 0315 trust model). The answers guard keeps a model-supplied answer out. An agent that posts the marker with the shared token outside the sanctioned writers is not stopped.
