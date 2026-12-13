# 3878. The pending review result prints the submit command and the submit default follows the PR author

## Status

Accepted, 2026-12-07 ([issue 3878](https://github.com/mfittko/dev-loops/issues/3878)).

Amends [3876](3876-main-session-review-dispatch-via-coordinator.md) for its opener line.

Amends [ADR 0335](./0335-human-style-review-submit.md) for the author-based submit default and the printed submit command only. Every other decision of that record stays in force, and that record changes only inside its `Status` section. [ADR 0054](./0054-provable-interactivity-review-submit-modes.md) stays unchanged: `--interactive-confirm` is still the proof of an interactive choice.

## Context

A background `dev-loop` coordinator cannot ask the operator, so a standalone review stops at `--submit pending`. Its hand-back read like a finished review, and nothing told the main session that the interactive submit choice (Phase 4) was still owed. The pending result printed no command, and rebuilding the submit re-run by hand failed three times: `--spec-authority` takes the `spec-context.mjs --identity-out` file, not the judge's `spec-authority-verdict.json`, and `--findings-ledger` takes the durable findings log, not the fan-in ledger. The human-style review was a recommendation that did not depend on the PR author, so a human author received the mechanical report.

Source: [issue 3878](https://github.com/mfittko/dev-loops/issues/3878).

## Decision

1. A `--gate review --submit pending` result that leaves a pending draft (`created`, or the `noop` over an own same-head pending draft) adds `submitCommand` and, for a human author, `openerPath`. No other mode or gate gains a field or an author read.
2. `submitCommand` is the poster's own argv without `--submit`, `--auto`, `--jq`, `--fields` and `--silent`, with `--require-pending` always appended (a `--gate review` only flag), run through `dev-loops-run --repo-root <main checkout>`. The values of the eight path flags are absolute, and each argument is POSIX-shell-quoted.
3. The poster reads the PR author once on that result. When `author.is_bot` is false, or the read fails, `submitCommand` ends with `--submit comment --human-opener-file <openerPath> --interactive-confirm`. For a bot author it ends with `--submit comment` and the result has no `openerPath`. This reverses the rejected alternative of ADR 0335, "ordering the submit choice by PR author": the default now follows the author, and the operator still chooses in Phase 4.
4. `openerPath` is the round's durable findings-log path with `.json` replaced by `.opener.md`. The poster does not write the opener; the coordinator drafts it there (ADR 0335, decision 6). A missing opener meets the existing `--human-opener-file` refusal with its named recovery.
5. The coordinator's hand-back packet sets `nextAction` to `phase4_submit_choice` and carries `commentUrl`, `openerPath` and `submitCommand` word for word. Only the main session runs `submitCommand`, after the operator's choice.
6. The poster adds no persisted state. A rerun at the same head prints the same command, and a command from an earlier head meets the "no own same-head pending review draft" refusal, which `--require-pending` triggers even without `--human-opener-file`.

Rejected: a typed hand-back validator and a `nextAction` field in the poster result (no code reads either; the result that carries `submitCommand` is the marker), renaming `--spec-authority` or `--findings-ledger` (breaks every caller; help text and the printed command remove the guesswork), accepting the judge or fan-in files in those flags (a second input shape per flag that weakens the round-match guard), and a poster that writes the opener (ADR 0335 gives it to the coordinator).

## Consequences

The main session gets one string to run, and a human-authored PR defaults to the human-style review. A failed author read costs one default, not the review. Revert by removing the wrapper in `main` and the help text.
