### Changed

- The shared issue and comment writes now live in one internal module with no dev-loops policy; commands behave as before (#4480)
- `@dev-loops/core/github/issue-ops` no longer exports `buildCreateArgs`, `resolveCreateBody` or `buildEditArgs` (#4480)
- `@dev-loops/core/github/issue-ops` no longer exports `buildStateChangeArgs` or `resolveEditBody` (#4480)
