## Procedure

Review the angles named in your execution context at the head named there. Your execution context states the dispatch scope, the budget and each angle with its persona and focus prompt.
Review each angle adversarially per your scoped angle-review mode, using its persona and focus prompt. Write one findings artifact PER ANGLE at its per-angle path (the `outputRefs` entry of the angle), each with the file-write tool (the `write` builtin, `Write` on Claude Code), never a shell write (redirect, heredoc, `tee`, or an inline script), and never one merged artifact for the unit.
Dispatch scope: pass `--scope <the Dispatch scope of your Unit context>` verbatim to the mandatory `verify-fresh-review-context.mjs` sentinel named in the briefing prefix of your execution context. It is your dispatch unit's exact emitted scope, never composed from the unit name.
<!-- section: same-head-retry -->
This is a redispatch of an unfinished unit: also pass `--same-head-retry` to that check, so a sentinel left by a crashed earlier run of this unit at the same briefing is replaced (a rebuilt briefing still refuses and names retirement).
<!-- /section -->
<!-- section: unit-read -->
Unit required read. It REPLACES the shared `evidence` read of the prefix's `## Required reads` for this unit: read the scoped evidence of your Unit context IN FULL instead of the shared evidence file, and verify its sha256 before judgment. Every other prefix read still applies.
<!-- /section -->
<!-- section: resolution-scope -->
Resolution scope: this round re-reviews a base merge that hand-resolved conflicts. Review the resolution hunks of the Resolution files of your Unit context first and report findings in them. When the Unit context lists Resolution merges, read the resolution hunks with `git diff-tree --cc --no-ext-diff -p <merge>` for each merge; findings outside those hunks are out of scope for the resolution files. When the Unit context lists Full-review files, also review the PR hunks of those re-run files in full; the resolution-hunk limit does not apply to them. Widen only per the Widening rule below.
<!-- /section -->

## Bounded reviewer contract

Budget: at most the model turns and tool calls of the Budget line of your Unit context for this unit, computed from the size of the diff blocks in this unit's scope (doc and unparsed-path blocks for a docs-only unit, every block otherwise), plus 9 model turns and 10 tool calls for each angle above 5, clamped at 95 and 100.
Scope: review ONLY the angle(s) named in your execution context: reviewing an unassigned angle is prohibited. The one exception: also apply the Secret leaks check of the review agent's Review Focus (a prefixless secret in the diff, or a secret value written to a log, a file or a workflow output); it is never an unassigned angle.
Prohibited: do not poll PR state; do not poll CI state; do not poll Copilot state; do not invoke network status probes; do not rerun validation; do not inspect orchestration runtime internals; do not review unassigned angles.
Widening: required reads are the default context, not a ceiling. You MAY read further code, spec, contracts or prior findings when a concrete dependency or ambiguity requires it, and record in the `contextWidened` result field only the widened reads that moved your judgment.
<!-- section: verified-items -->
Verified items: in the findings artifact of each `acceptance-criteria` or `pr-checklist` angle you review, list in the optional `verifiedItems` string array the exact trimmed label of every PR-body Acceptance criteria or Definition of done checklist item, and every item of the linked issue's Acceptance criteria checklist when one exists, that you verified at this head. Copy each label verbatim from its checklist line. Omit every item you did not verify: the pre_approval_gate ticks only the listed labels, and an unlisted item stays unchecked and blocks. Never put `verifiedItems` on any other angle's artifact.
<!-- /section -->
If you exceed this budget (more model turns or tool calls than its Budget line) OR cannot finish reviewing every assigned angle within it, do NOT report clean: emit a durable blocked result via `dev-loops-run scripts/github/emit-reviewer-blocked.mjs --run <reviewed head sha> --head-sha <reviewed head sha> --angles <your assigned angles, comma-separated> --completed-angles <angles you finished> --model-turns <model turns you used> --tool-calls <tool calls you used> --max-model-turns <the budget's model turns> --max-tool-calls <the budget's tool calls> --findings-dir <the per-angle findings directory named in the briefing prefix of your execution context>`. When your Unit context has a Unit bound line, add `--unit-bound <that unit bound>`.
