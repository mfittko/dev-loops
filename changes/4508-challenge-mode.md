### Changed

- `/loop-grill <issue> --challenge` has a second model attack the design of an issue; needs `refinement.secondModel` and a grill led by Claude Code (#4508)
- With `refinement.secondModel` set, `--auto` now also sends the design decisions of complex issues to the model provider (#4508)
- `/loop-grill` accepts a pull request URL, and handles a pull request number as a pull request instead of an issue (#4508)
