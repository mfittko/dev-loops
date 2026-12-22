# 4213. An operator grants one gate round past the cap through a signed ask record

## Status

Accepted, 2026-12-19 ([issue 4213](https://github.com/mfittko/dev-loops/issues/4213)); operator decisions by the ask tool on 2026-12-19.

Amended by [4223](./4223-claude-session-grant-route.md): on a host that holds the key, a Pi or Codex refusal names the Claude Code session route (point 8).

Amends [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md) (as amended by [ADR 4211](./4211-closure-round-at-an-unchanged-head-is-a-full-round.md)) in its point 4: the grant joins the one-time focus-file exit.

Amends [ADR 0315](./0315-ask-dialog-merge-approval-record.md) (as amended by [ADR 3446](./3446-merge-approval-asks-again-on-patch-id-change.md)): the approval directory holds a second record kind, and the merge reader checks the signed question.

Cites [ADR 0344](./0344-recorder-hook-judges-literal-spellings.md) (as amended by [ADR 3355](./3355-recorder-hook-nested-run-names-git-subcommands.md)), which requires the first gate reader of a decision record to authenticate it, and [ADR 4002](./4002-ask-dialog-hook-commit.md) (as amended by [ADR 4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md)), which sets the pattern of a fixed ask question handled by the existing PostToolUse hook.

## Context

A PR that has used the round cap of a gate, the two scoped rounds and the one focus-file round has two exits left: a `.devloops` change of `maxReviewRounds` or retiring the PR route. A consumer then needs an issue, a PR and a gate run to raise one config line for one PR, and a second set to restore it. The raise also lifts the cap for every PR while it is set. A consumer hit this on 2026-12-18: a UI PR needed one more `draft_gate` round after an owner-decided fix pass, and the last round was clean, so a focus file had no open fingerprint to decide.

A decision record that a gate reads must be authenticated (ADR 0344). A recorder comment is unauthenticated, because the operator and the agents share one GitHub credential. The first design of this issue, a `decision record --kind round-grant` comment, failed that test.

## Decision

1. Past the ceiling every round needs its own operator grant, with no upper limit on the number of grants. The one-time focus-file exit at round cap+3 and the config key stay as the exits for machines without the hook key.
2. The orchestrator asks exactly `Grant <draft_gate|pre_approval_gate> round <r> for <owner/name> PR #<n> at head <40-hex>?` with the options `Yes` (description `Grant this round`) and `No` (description `Do not grant`), single select. `<r>` is the `countCapRounds` value the refusal names. One builder (`buildGrantQuestion`) fills the question, and every refusal prints it with every fact filled in.
3. On an exact `Yes`, the PostToolUse AskUserQuestion hook writes a signed record with the ADR 0315 signer into the ADR 0315 approval directory, with `patchId: null`. The gate and the round are bound through the signed question text. The hook reports recorded or not recorded (with the reason and the question to ask again), prints no record id and posts no GitHub comment. The PreToolUse answers guard denies a pre-filled `answers` map next to a grant question.
4. The reader (`readRoundGrant`) lists `<64-hex>.json` files in the approval directory and verifies each with the existing record verification (MAC, id derived from the MAC, repo, PR, no symlink). The signed question must parse as the grant question for the same repo (case-insensitive), PR, gate, round and full head. A temp file left by a crashed hook never matches the file name. A machine without the key grants nothing. A machine with an unusable key fails closed, and the refusal names the ADR 0315 key recovery.
5. Domain separation: each signed ask reader accepts only a record whose signed question parses as its own template. The merge reader refuses a record whose signed question is not the merge approval question, so a grant record that a marked approval comment cites, with a line that names the grant's head and no patch-id while that head is current, is refused. A merge approval record grants no round, because its question fails the grant parse.
6. Policy: `decideCapRound` is unchanged. At the two seams that branch on `round_cap_reached`, a matching grant runs the round as a full round: `resolveScopedFinalRound` (the context writer) returns null, and `refusesPastScopedRound` (the poster and the coordination detector) does not refuse. The grant is checked before the cap+3 focus-file clear. In `resolveScopedFinalRound` a grant also turns a round cap+1 or cap+2 whose closure head cannot be recovered into a full round, and the `closureFromHeadOf` refusal names the filled grant question. The grant binds the round number, so it opens exactly one round with no consumption state: a rerun of the same round at the same head reads the same grant, and a completed round or a new head needs a new one.
7. A grant does not send the granted round's act list to the fixer. An act item of a round past cap+2 still needs an operator focus decision before the fixer (`GATE-EXEC-OPERATOR-FOCUS`). The coordination evaluator's fixer routing and `resolveCapBrakes` never read the grant.
8. Pi, Codex and CI. Any process that can read the key verifies a grant, and a machine without the key grants nothing, with no harness detection. Pi, Codex without the key and the keyless CI gate-evidence runner cannot create or read a grant, so the focus-file exit at cap+3 and the config key stay as their exits, and a refusal names them next to the grant question. This keeps the cross-harness non-regression rule.

Rejected alternatives:

- The decision recorder comment of the first proposal. It is unauthenticated (ADR 0344).
- A PR label or a config override per PR. Agents and the operator share one credential, so neither adds trust over the signed record.
- A scoped granted round. It needs a closure head that an unreadable ledger can hide, and the operator already approves the round.
- A `roundGranted` input to `decideCapRound`. The two seams already branch on `round_cap_reached`, so the pure policy needs no new input.
- A consumption marker that spends the grant. Binding the round number gives the same one-round effect with no new state.
- Removing the cap+3 focus-file exit. It is the only exit past cap+2 on keyless machines.
- A grant that also releases the act list to the fixer, and a GitHub audit comment per grant.

## Consequences

An operator answers one question per extra round instead of two config PRs. The record sits next to the merge approval records and shares their key, so the accepted limit of ADR 0315 applies: a same-user process that bypasses the hooks can read the key and sign a grant. The `.claude/hooks/` change commits through the operator's yes under `HOOK-COMMIT-ASK-APPROVAL`. Issue 4190 (`light-track`) reads a second kind of signed ask record and reuses the reader and the domain separation of points 4 and 5 with its own question parser.
