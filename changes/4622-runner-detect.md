### Changed

- Eleven `scripts/loop/detect-*.mjs` commands run on one runner: one `Unknown argument` text, a `-`-leading value reads as missing, and `--help=<value>` is refused (#4622)
- Issue state and body reads go through gh-wire (token variable, else `gh auth token`); the PR search of the tracker-first detector still needs `gh` (#4622)
- `detect-tracker-first-loop-state` refuses `#7` and an issue URL for `--issue`, and `HOST/owner/name` for `--repo` (#4622)
