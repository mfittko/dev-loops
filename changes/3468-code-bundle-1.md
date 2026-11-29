### Changed

- Breaking: deleted dead code and kept one copy of each duplicated helper; `runChild` takes `cwd`; the `@dev-loops/core` exports `runCommand`, `requireOptionValue` (`./cli/primitives`), `matchesDiffExcludeGlob` (`./loop/review-dispatch-plan`) and `SPIKE_EXIT_ACTION` (`./loop/spike-exit-contract`) are removed, and `detect-internal-only-pr.mjs` no longer accepts `--label-check`; an importer or caller of a removed name fails after upgrade (#3468)
- Fixed `analyzeT0` on a malformed line, `diffHasSecuritySeam` hunk headers, the queue driver column cache and the standing-authorization default-branch read (#3468)
