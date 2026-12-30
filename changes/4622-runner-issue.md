### Changed

- The issue, milestone, sub-issue, tracker-spec, `queue add` and `queue move` commands run on the command runner; a refused unknown option names its recovery (#4622)
- These commands now refuse `--help=<value>`, `--help` ends option parsing, and `resolve-tracker-local-spec --issue-url` applies `--fields` (#4622)
