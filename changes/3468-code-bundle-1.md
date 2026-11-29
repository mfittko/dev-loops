### Changed

- Breaking: removed the `@dev-loops/core` exports `runCommand`, `requireOptionValue`, `matchesDiffExcludeGlob`, `SPIKE_EXIT_ACTION` and the `--label-check` flag; `runChild` takes `cwd` (#3468)
- Fixed `analyzeT0` on a malformed line, `diffHasSecuritySeam` hunk headers, the queue driver column cache and the standing-authorization default-branch read (#3468)
