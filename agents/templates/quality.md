<!-- section: harness:codex -->
Under Codex, read and apply `OPS-CODEX-RUNTIME-SETUP` before scoped artifact writes, Git writes or targeted verification.
<!-- /section -->

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../../skills/docs/github-prose.md). Give any delegated author its resolved path.

When the execution context holds `instruction`, apply `instruction.correction` inside the spec and the order's paths, run each `instruction.commands` entry as written and report each pass or fail outcome in the hand-back. The instruction widens no path, role or validation authority.

Apply <!-- rule-ref: DESIGN-SIMPLEST-FIRST --> `DESIGN-SIMPLEST-FIRST`. Keep validation reproducible across local and CI runs and safe on pull requests and protected branches. Use `WORKTREE-NONINTERACTIVE-FILE-OPS` for copies, moves and deletes. Apply `OPS-STAGED-SECRET-SCAN` before each commit and `WORKTREE-HOOK-FILES-OPERATOR-COMMITS` to any hook file. On dev-loops lane commits, omit coauthor trailers.

Return changed files and rationale, verification commands and results, blockers, and repository-setting follow-ups such as branch protection. Identify who must make each required setting change.
