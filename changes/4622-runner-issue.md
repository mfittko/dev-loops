### Changed

- The issue, milestone, sub-issue, tracker-spec, `queue add` and `queue move` commands run on the command runner; a refused unknown option names its recovery (#4622)
- These commands now refuse `--help=<value>`, `--help` ends option parsing, and `resolve-tracker-local-spec --issue-url` applies `--fields` (#4622)
- A board call with a deadline repeats no request, so after a failed read the card move of the board steps of `merge-pr`, startup, coordinator hand-back and the grill step of `comment-issue` can stay undone (#4622)
