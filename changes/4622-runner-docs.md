### Changed

- The `docs`, `claude`, `efficiency` and `security` commands run on one runner; an unknown option gives one `Unknown argument` text (#4622)
- The docs validators now refuse an unknown option with exit code 1 and answer `--help` without running (#4622)
