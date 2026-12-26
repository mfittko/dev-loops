# 4580. The orchestrator decides a question that a rule or a fact settles

## Status

Accepted, 2026-12-26 ([issue 4580](https://github.com/mfittko/dev-loops/issues/4580)); [operator decisions of 2026-12-26](https://github.com/mfittko/dev-loops/issues/4580#issuecomment-8094726571).

Amends [0270](./0270-operator-principles-steer-fit-ask.md): decision 3 gets a confirmation test, narrowed categories, a recommended answer and a decision record.

Amends [2715](./2715-spec-change-reported-not-blocked.md) (decision 3): an edit that passes the no-effect test needs no operator decision.

Amends [4082](./4082-orchestrator-round-recovery.md) (decision D-N): the refusal for an open spec decision is a `spec_cannot_decide` question and no `destructive_action`.

Amends [4171](./4171-open-human-decision-record.md) (decision 3): an orchestrator edit that passes the no-effect test can also close the open decision.

The hand-back format of [3318](./3318-handback-questions-operator-scope.md) stays in force.

## Context

`MAIN-AGENT-OPERATOR-QUESTION-SCOPE` had no test that separates a real decision from a confirmation. In one consumer repository on one day the orchestrator asked the operator 11 questions. In 9 of them the operator picked the recommended option unchanged. Two questions needed the operator: a product choice between two user-visible behaviors, where the operator chose the option that was not recommended, and a production deploy.

## Decision

1. Before a question goes to the operator, the asking agent applies a confirmation test. The categories "scope departures" and "undecidable spec" are narrowed. The text is in the [main-agent contract](../../skills/docs/main-agent-contract.md).
2. An edit that passes the no-effect test needs no operator decision. The test is in `SPEC-AUTHORITY-SPEC-CHANGE-RECORD` in [spec authority](../../skills/docs/spec-authority-contract.md).
3. Every operator question carries a recommended option with reason and source. `MERGE-ASK-APPROVAL` is exempt.
4. The orchestrator records in the spec of record each hand-back question and open spec decision that it decides itself, and each no-effect edit that it makes.

## Alternatives rejected

- A required `recommendation` field in `openQuestions`. The operator chose contract text.
- A classifier for questions. The input is free text, which `PURPOSE-DETERMINISTIC-FIT` leaves to judgement.
- A free edit of a criterion that matches verified behavior. Working code shows what exists and not what was intended.
- A new rule ID, and narrower conditions for the judge. A wrong judge decision would drop a finding.

## Consequences

The new text is `doc` enforced. The runtime check of `SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT` is unchanged. The verdict still shows the `**Spec change:**` line for a no-effect edit, and the recorded line quotes both texts. No code, validator check, hook or judge condition changes.
