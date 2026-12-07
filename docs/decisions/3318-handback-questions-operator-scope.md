# 3318. A hand-back question carries an operator-owned scope or the coordinator answers it

## Status

Accepted — 2026-12-07 ([issue 3318](https://github.com/mfittko/dev-loops/issues/3318)).

Amends [0270](0270-operator-principles-steer-fit-ask.md): the coordinator, not only the orchestrator, applies `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` before a question leaves the lane.

## Context

Source: [issue 3318](https://github.com/mfittko/dev-loops/issues/3318).

Lane coordinators put questions in their hand-back packets that the contracts or the tooling already answer. On 2026-11-20 one hand-back asked who writes a missing durable findings log, one asked for a `--spec-identity` value that the work order carries, and several asked whether a deferred low should be filed. Each question cost a round trip and could stall a lane. A subagent has no question tool, so the hand-back is its only channel. ADR 0270 and `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` bind the orchestrator, and no tool checked a hand-back.

## Decision

The free-text open question of the compact relay packet becomes an optional typed list `openQuestions`. Each entry is `{ question, scope }`. `scope` is one token of `OPERATOR_QUESTION_SCOPES`, which maps one to one to the categories of `MAIN-AGENT-OPERATOR-QUESTION-SCOPE`: `operator_owned_line`, `adr_acceptance`, `scope_departure`, `mechanism_choice`, `destructive_action`, `denial`, `spec_cannot_decide` and `conflicting_state`.

`validateCoordinatorHandback` refuses a packet whose `openQuestions` is not an array, or holds an entry with an empty `question` or a `scope` outside the list (`question_not_operator_scope`). Its `recovery` tells the coordinator to answer the question from the contracts, name the source in the evidence links and continue. The coordinator applies `MAIN-AGENT-OPERATOR-QUESTION-SCOPE` before a question leaves its lane.

The gate round `questions[]` report of [ADR 0345](0345-a-question-never-blocks.md) stays a separate hand-back item and is not an `openQuestions` entry.

Rejected: a `selfAnswered` entry type (the orchestrator would read it and act on nothing; the answer belongs in the coordinator's action and evidence), a free-text rule-ID field (every question would cite the rule and pass), a hook that scans the hand-back text for question marks (heuristic, and it touches the vendored hook bundle), and a rule that lets a coordinator continue past a question only a PR mutation could answer (`COORDINATOR-HANDBACK-ONE-REPORT` and the run-ending cases already cover it).

## Consequences

A question that the contracts answer stops reaching the orchestrator. The validator reads the packet file only, and checks the `openQuestions` key only. A free-text question under another packet key, like the free text of the `SubagentHandback` message, stays unchecked and rests on the contract text. When must-ask categories change, `OPERATOR_QUESTION_SCOPES` changes with them. No hook, new script or rule ID is added.
