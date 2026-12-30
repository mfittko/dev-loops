### Changed

- The review-thread commands and `wait-issue-comment` run on the command runner: a wrong `--jq` or `--fields` exits 2 first, and an unknown option names its recovery (#4622)
- `unresolve-review-thread` and `wait-issue-comment` call GitHub through gh-wire, so a failed request reports the text of the GitHub client (#4622)
