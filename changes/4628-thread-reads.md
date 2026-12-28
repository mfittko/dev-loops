### Changed

- The shared review thread, issue comment, review and `view-pr` comment reads go through gh-wire and start `gh` only for the login (#4628)
- These reads refuse a missing field or a cut list; without the `gh` program they read with `GH_TOKEN` or `GITHUB_TOKEN` (#4628)
- Errors of these reads carry the message of GitHub without the prefix `gh command failed:` (#4628)
