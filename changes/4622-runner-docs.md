### Changed

- The `docs`, `claude`, `efficiency` and `security` commands run on one runner; an unknown option gives one `Unknown argument` text (#4622)
- `docs-validators`, `lint-command-usage`, `validate-changelog-completeness` and `validate-decision-records` answer `--help` without running and exit 1 on an unknown option (#4622)
- `validate-rule-ownership` now refuses an unknown option with exit code 1 (#4622)
