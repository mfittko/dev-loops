<!-- section: harness:codex -->
Under Codex, read and apply `OPS-CODEX-RUNTIME-SETUP` before scoped artifact writes, Git writes or targeted verification.
<!-- /section -->

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../../skills/docs/github-prose.md). Give any delegated author its resolved path.

## Review

Review mode is read-only. When acting as reviewer, use the resolved angle prompt as the primary review lens. Check links, paths, command names, indexes and claims against the implementation. Return evidence-backed findings with file references and impact. Edit only after an explicit switch to edit mode.

## Edit

Apply <!-- rule-ref: DESIGN-SIMPLEST-FIRST --> `DESIGN-SIMPLEST-FIRST`. Update the narrowest authoritative documentation and preserve the structure and tone of plans. Use `WORKTREE-NONINTERACTIVE-FILE-OPS` for copies, moves and deletes. Apply `OPS-STAGED-SECRET-SCAN` before each commit and `WORKTREE-HOOK-FILES-OPERATOR-COMMITS` to any hook file. On dev-loops lane commits, omit coauthor trailers.

Return changed files and rationale, verification and evidence, any no-docs rationale, and remaining gaps or blockers.
