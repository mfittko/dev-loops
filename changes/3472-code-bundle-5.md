### Changed

- `review_pr_ui` on a non-PR canonical target reconciles in the startup bundle; before, it routed to a write-capable strategy (#3472)
- A startup reconcile reports the passed `loopState` and the requested `executionMode`, not `unknown` and the bounded default (#3472)
- `conductor-monitor` interprets each PR with the `.devloops` refinement config, including `maxCopilotRounds` (#3472)
- `conductor-monitor` no longer runs the GitHub status pre-flight; `--skip-status-check` and its two env vars are removed (#3472)
- A missing `.pi/dev-loop/defaults` layer adds no config warning (#3472)
- `detect-internal-only-pr` reads `internalPathPatterns` from the loaded dev-loop config; its `--config` flag is removed (#3472)
- A linked refinement doc counts toward the refinement floor only when the caller confirms it resolves (#3472)
- `validatePrBodySpec` counts AC and DoD checkboxes nested under a `###` sub-heading (#3472)
- Plan promotion neutralizes `closes owner/repo#N` and `closes: #N`, accepts an empty front-matter block and pushes the link commit (#3472)
- `Closes: #N` now counts as a closing reference (#3472)
- The scope-boundary checker ignores "does not own Y"; the ADR waiver ignores cross-repo closing keywords in code; `loop info` reads AC presence from the refinement check (#3472)
