### Changed

- The `docs`, `claude`, `efficiency` and `security` commands run on one runner; an unknown option gives one `Unknown argument` text (#4622)
- `docs-validators`, `lint-command-usage`, `validate-changelog-completeness`, `validate-decision-records` and `validate-rule-ownership` now refuse an unknown option with exit code 1; the first four now answer `--help` without running (#4622)
