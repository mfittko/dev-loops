### Changed

- `comment-issue --body-file -` posts the body from stdin; before, it failed under Node (#3470)
- The container default command is `node cli/index.mjs`; before, `dev-loops` was not on the container path (#3470)
- `edit-pr`, `edit-issue`, `create-pr` and `ui-review-report` read `--enforce-grill=false` and `--allow-cross-issue=false` as false (#3470)
- The same commands read `--submit-authorized=false` and `--dry-run=false` as false; before, `--submit-authorized=false` enabled submission (#3470)
- Missing flag values in the queue scripts under `scripts/projects` report `Missing value for --<flag>` and still exit 1 (#3470)
- `ui-review-report` refuses when the live PR head is unknown and names the recovery: re-run once `loop info --pr` returns the head (#3470)
- Before, the `ui-review-report` head pin passed on an unknown head (#3470)
- `debt-remediate` without `--repo` targets the repository of the working directory (#3470)
- `run-queue` reads the queue and config of that repository (#3470)
- The Pi `gh pr ready` guard runs `pre-pr-ready-gate.mjs` from the toolchain path (#3470)
- A comment body that is exactly `null` is now refused, and the empty comment body error reads `--body is empty` (#3470)
- UI review teardown drops the rows of the drive result when no `--row-manifest` is given (#3470)
