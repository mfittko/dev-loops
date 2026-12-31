### Changed

- The draft gate reads closing keywords from a PR body as the PR body checks do, and ignores keywords inside code; it still reads no `owner/repo#N` form (#4626)
- PR body rules and reference parsers moved out of `@dev-loops/core/loop/issue-refinement-artifact` into new core modules (#4626)
