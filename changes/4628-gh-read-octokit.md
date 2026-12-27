### Changed

- `gh-read.mjs` reads GitHub through the gh-wire package and no longer starts `gh` for a read. `gh` stays the source of the login. `pr-list --json` accepts the scalar fields and the simple object fields of a pull request; an unknown field is refused and the message lists the available fields. These fields of `gh pr list --json` are now refused: `autoMergeRequest`, `comments`, `commits`, `files`, `fullDatabaseId`, `latestReviews`, `projectCards`, `projectItems`, `reactionGroups`, `reviewRequests`, `reviews`, `statusCheckRollup` (#4628)
