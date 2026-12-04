### Added

- `edit-issue.mjs` takes repeatable `--add-label` and `--remove-label`, and label writes check the new `workflow.labelAllowlist` config key (#3796)
- The Bash gate denies raw `gh label create` for every actor and names `scripts/github/create-label.mjs --name` (#3796)
