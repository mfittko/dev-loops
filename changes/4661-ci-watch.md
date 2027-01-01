### Changed

- `loop watch-ci` and the watch cycle wait out a GitHub rate limit; a `changed` result of `watch-ci` and `wait-pr-checks` names the command that waits for the new head (#4661)
- A CI or Copilot review wait stops on the caller's expired runner claim and names the claim command; with a run id, an unreadable claim file stops it too; a `--no-claim` wait goes on (#4661)
- `watch-ci --commit` reads a run list at the limit of 100 and a completed run without a known conclusion as pending (#4661)
- `ready-for-review`, `gh pr ready` and `reconcile-draft-gate` ignore the loop's own Gate evidence checks; a head without other checks is not green (#4661)
- `watch-ci --commit` and `rerun-failed-ci` without `--run-id` leave out the loop's own Gate evidence workflow runs (#4661)
