### Changed

- npm publish requires a successful CI run of the tagged commit and no longer repeats the verification; push a release tag only after CI passed (#4534)
- The release approval check reads the repository comments since the release commit instead of using GitHub search (#4534)
- The release runbook adds the release check, the merge hold (`RELEASE-MERGE-HOLD`) and the npm version check (#4534)
