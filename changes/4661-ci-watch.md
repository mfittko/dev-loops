### Changed

- `loop watch-ci` and the watch cycle wait out a GitHub rate limit; a `changed` result of a CI wait names the command that waits for the new head (#4661)
- A CI or Copilot review wait stops when the caller's own runner claim expired and names the claim command (#4661)
- `watch-ci --commit` reads a run list at the limit of 100 and a completed run without a conclusion as pending (#4661)
- `ready-for-review`, `gh pr ready` and `reconcile-draft-gate` ignore the loop's own Gate evidence checks; a head without other checks is not green (#4661)
