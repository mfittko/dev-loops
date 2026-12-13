# 3905. A human-style review shows its opener in the pending draft, previews before it submits and keeps gate tooling out of the review

## Status

Accepted, 2026-12-09 ([issue 3905](https://github.com/mfittko/dev-loops/issues/3905)).

Amends [ADR 0335](./0335-human-style-review-submit.md) for the pending opener and the approve `Next action` line. Every other decision of that record stays in force, and that record changes only inside its `Status` section.

Amends [ADR 0138](./0138-gate-verdict-body-visibility-by-judge-disposition.md) for the `review` gate only: a finding with the angle `gate-evidence` is not part of the visible set there. The visible-set rule of every other gate stays in force, and that record changes only inside its `Status` section.

Amended by [ADR 3911](./3911-human-review-render.md): the human mode renders the inline comments and the body like a person wrote them, which replaces the rejected `--audience human` render mode for a human author. The Consequences claim that the confirm token proves the exact previewed body was shown is corrected: `--confirmed-preview` binds the write to the previewed submit mode and body, and `--interactive-confirm` still proves only the documented command shape (ADR 0054).

[ADR 0054](./0054-provable-interactivity-review-submit-modes.md) stays unchanged: `--interactive-confirm` is still a token that proves only the documented command shape, and no TTY probe is added. [ADR 0326](./0326-draft-gate-runs-at-a-stale-base.md) stays unchanged: the stale-base record of the `review` gate is still recorded and the run continues.

## Context

A human-authored PR receives a review that must read as a human review. Four defects stood in the way on the `--review` route.

1. The pending draft always held the mechanical gate report. `--human-opener-file` was accepted only on `--submit comment` and `--submit approve`, so the operator could not read the human-facing draft on GitHub before the submit. A raw edit of the draft is refused by the `ADR-TRIPWIRE-STANDING-WAIVER` hook, and the compliant `pr edit` and `issue edit` forms cannot edit a review.
2. `--interactive-confirm` confirmed nothing by itself. From an agent session with stdin at `/dev/null`, `--submit approve --human-opener-file <path> --interactive-confirm` submitted at once with no preview and no prompt.
3. Findings about the gate's own local validation (`base_stale_integrate_first`, no suite ran) reached the PR author as `act` items, although CI was green.
4. The collapsed block of an approved review still said "fix the 2 items this review lists; this review does not approve or block the PR". A ledger summary that began with `suggestion:` rendered as `suggestion: suggestion:`.

Source: [issue 3905](https://github.com/mfittko/dev-loops/issues/3905).

## Decision

1. `--gate review --submit pending --human-opener-file <path>` is accepted without `--interactive-confirm`, because a pending draft is author-only and sends no review event. It keeps every other opener refusal, including `--auto`, and it needs an own same-head pending draft (the first `--submit pending` post). It rewrites that draft's body in place through `updateGateReview`: the opener is visible and the mechanical body sits in the `dev-loops review details` block. A body that already carries the wrapper is unwrapped first (the text between `<summary>dev-loops review details</summary>` plus a blank line and the last `</details>`), so a re-run and the later Phase 4 submit never nest the block. The pending-draft lookup reads the gate header inside the wrapper, so the rewritten draft stays resolvable. The opener refusal of `<details>` keeps the unwrap unambiguous.
2. `buildReviewSubmitCommand` drops an incoming `--human-opener-file` and `--confirmed-preview` value, so the printed `submitCommand` carries each flag at most once.
3. A `--gate review` call with `--interactive-confirm` and no `--confirmed-preview` previews before it writes, whatever the `--submit` mode. It makes no GitHub write (no untrusted-comments note, tick, stale-pending delete or review update either) and returns `action: "preview"`, `previewBody` (for `discard`, the body of the draft it would delete) and `previewSha256`, the sha256 of the submit mode, a newline and `previewBody`. The hash binds the mode, so a `request-changes` or `discard` hash never confirms an `approve` over the same draft. A second call that adds `--confirmed-preview <sha256>` recomputes the mode and the body and writes only when the hash matches. A mismatch is refused before any write, and its `recovery` names the re-run without `--confirmed-preview`. `--confirmed-preview` without `--interactive-confirm`, with `--auto`, with another gate or with a value that is not a sha256 is refused.
4. On `--gate review`, a finding with the angle `gate-evidence` is removed from the loaded ledger and from `--findings-json` before the round renders. On the `review` gate, a `findings_present` round left with no finding after the `gate-evidence` filter posts as `clean`, from a ledger or from `--findings-json`, including when only clean angle sections remain; `blocked` stays; the durable findings log (ADR 0275) is unchanged and keeps its verdict. The removed finding appears in no inline comment, body list, digest or act count. The poster returns those findings in the result field `operatorOnly`, and the coordinator reports them to the operator in its hand-back.
5. On `--submit approve --human-opener-file`, the `**Next action:**` line inside the details block reads `**Next action:** none; the reviewer approved this PR.` The line stays, because `parseGateReviewCommentBody` requires it. `--submit comment` keeps the original line.
6. In the human-lead inline layout, a summary that already starts with `blocking:`, `suggestion:`, `nit:` or `question:` loses that prefix before the poster adds its own lead.

Rejected: a TTY probe (ADR 0054 rejected it, and it breaks the main-session Phase 4 path of ADR 3878), a persisted preview record (state with crash and replacement cases, where a recomputed hash needs none), a `--audience human` render mode or a second review poster (a second render path for the same body, rejected by ADR 0335), a per-finding `kind` field on the ledger to mark tooling findings (a schema change across fan-in, ledger writer and poster, where `angle` already marks them), and dropping the `Next action` line (the review parser requires it).

## Consequences

The operator reads the human-facing draft on GitHub before the submit, and the confirm token now proves that the exact previewed body was shown. A body that changes between the preview and the confirm needs a new preview. A `--submit approve` or `--submit request-changes` call that finds no own same-head pending draft previews the final body to be created and deletes a stale pending draft only after the matching `--confirmed-preview` hash. Revert by removing the preview helper, the unwrap helper and the ledger filter in the poster.
