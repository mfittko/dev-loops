### Changed

- A denied write by a developer, docs or quality worker now says why its grant was dropped (#4626)
- `@dev-loops/core/github/ask-merge-approval` drops `has*Question`, `classify*Outcome` and `extractYes*` for Approval, Grant, LightTrack, CopilotDisposition and HookDiff (#4626)
- Use `hasAskQuestion`, `classifyAskOutcome` and `extractYesAnswer` with an `ASK_KINDS` id instead of those functions (#4626)
- `@dev-loops/core/loop/bash-command-classify` no longer exports `isGhPrMergeCommand` or `extractPrNumberFromGhPrMerge` (#4626)
- It also drops `extractRepoFlagFromGhPrMerge` and `extractRepoFlagFromGhPr{Ready,Create}Anywhere` (#4626)
- It also drops `rawBodyWriteCommandView`, `rawBodyWriteSegments` and `rawBodyWriteApiTargetsProtectedPath` (#4626)
- `decideBashGate` in `@dev-loops/core/claude/hook-decisions` denies an indexed `--repo-root` pull line without `rootPullIndexed` from `isRootPullLineWithIndexEntry` (#4626)
- `decideJudgeWriteGuard` there denies an indexed verdict file without `layoutVerdictIndexed` from `isIndexedEmitterVerdict` (#4626)
