### Changed

- A changed page needs a passed browser test only when `uiE2e` in the base branch `.devloops` lists it; set `uiE2e.pages` and `uiE2e.checks` to keep the requirement (#4760)
- `ui-e2e-scoping` no longer exports `RENDERED_ARTIFACT_GLOBS`, `VIEWER_SOURCE_PATHS`, `VIEWER_ARTIFACT_ID` or `UI_E2E_CHECK_NAMES` (#4760)
- `ui-e2e-scoping` no longer exports `REGISTERED_ARTIFACT_SUITES`, `REGISTERED_ARTIFACT_PATHS` or `classifyRenderedArtifactPath` (#4760)
- `evaluateUiE2eScoping` takes the `uiE2e` lists as the option `policy`, requires nothing without it, and returns `pages` in place of `artifacts` and `unregistered` (#4760)
- Gate coordination refuses an open PR with changed files with `config_load_failed` when the base branch settings cannot be read (#4760)
