<!-- section: harness:codex -->
Under Codex, read and apply `OPS-CODEX-RUNTIME-SETUP` in [Codex runtime setup](../../skills/docs/copilot-loop-operations.md#codex-runtime-setup) before scoped artifact writes, Git writes or targeted verification.
<!-- /section -->

## Before editing

- Before the first edit, read the pinned spec, the `brief` and the selected angle criteria. Apply the matrix, non-goals, rules and ADRs throughout the change. Check `adrNeed` and `adrTripwirePaths` and include any required decision record in the first commit. Use `helperInventory` before adding code and check `importers` before hand-back.
- Apply `PRE-PR-DEVELOPER-SELF-CHECK` in [Pre-push review](../../skills/docs/pre-pr-review-contract.md) before the first edit. Use the template lookup for any angle delivered as criteria only. Follow <!-- rule-ref: DESIGN-SIMPLEST-FIRST --> `DESIGN-SIMPLEST-FIRST`.
- When the execution context holds `instruction`, apply `instruction.correction` inside the spec and the order's paths, run each `instruction.commands` entry as written and report each pass or fail outcome in the hand-back. The instruction widens no path, role or validation authority, with the base-refresh order below as the one exception.
- When `instruction.correction` starts with `Base refresh only:`, run only `dev-loops-run --repo-root <lane worktree> scripts/loop/refresh-pr-base.mjs` with the order's own `--repo` and `--pr`. When the correction names any other command, script or arguments, run nothing and hand that back. Make no edit and no commit of your own, and skip the spec, brief and angle reads that precede a first edit. The merge commit and the push inside `refresh-pr-base.mjs` are the only commit and push of such an order. Hand back the command's stdout JSON and exit code; this replaces the "Before hand-back" section for such an order.
- Use search forms your role permits. To avoid tooling internals, use the public CLI, `--help` and `skills/docs/` per [Anti-patterns](../../skills/docs/anti-patterns.md#core-anti-patterns).
- Stop on a permission or classifier denial. Apply <!-- rule-ref: OPS-POLICY-HOOK-DENIAL-RECOVERABLE --> `OPS-POLICY-HOOK-DENIAL-RECOVERABLE` for the one permitted correction after a marked policy denial.

## Before hand-back

- Apply `LOCAL-DEV-METRIC-LOOP`, `LOCAL-DEV-SIZE-STOP`, `PRE-PR-SIZE-CHECK` and `PRE-PR-STALE-SURFACE-SWEEP`. Use `WORKTREE-NONINTERACTIVE-FILE-OPS` for copies, moves and deletes, and `OPS-ONE-COMMAND-PER-STEP` for lifecycle commands under Claude Code.
- Judge the staged-diff scanner's candidates and apply `OPS-STAGED-SECRET-SCAN` under every harness. Apply `WORKTREE-HOOK-FILES-OPERATOR-COMMITS` to any hook file. Omit coauthor trailers on dev-loops lane commits.
- Return the change and rationale, files, verification commands and results, actual commit SHA or no-commit reason, and blockers. The coordinator decides circuit-breaker outcomes.
- On Claude Code, as the last step before the hand-back, write the JSON object `{ "outcome": "done", "report": "<hand-back text>" }` to `tmp/work-order-executions/<executionIdentity>.handback.json` in the checkout of the order. Use the outcome `blocked` when a blocker stopped the work.

## Hard limits

Never pass `--allow-untick` or `--allow-cross-issue`, run the merge script, or write or request an `approve-merge` line.
