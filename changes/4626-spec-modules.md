### Changed

- Startup, gate context, the usability judge and the draft gate read PR body closing keywords as the body checks do and skip keywords in code; they still read no `owner/repo#N` form (#4626)
- Coverage globs of the spec authority now match with `matchesGlob`, so `**` crosses path segments (#4626)
- PR body rules and reference parsers moved out of `@dev-loops/core/loop/issue-refinement-artifact` into new core modules (#4626)
- `@dev-loops/core/github/closing-ref-guard` no longer exports `extractSliceRef` and `extractLoneRefsIssue`; import them from `github/issue-references` (#4626)
- The section parser, the grill snapshot and the pickup gate moved to `loop/markdown-sections`, `loop/refinement-grill-state` and `loop/pickup-refinement-gate` (#4626)
