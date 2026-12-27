### Changed

- `gh-read.mjs` reads GitHub through the gh-wire package and starts `gh` only for the login (#4628)
- `pr-list --json` refuses an unknown field and lists the available fields (#4628)
- Now refused by `pr-list --json`: `autoMergeRequest`, `comments`, `commits`, `files`, `fullDatabaseId`, `latestReviews`, `projectCards`, `projectItems` (#4628)
- Also refused by `pr-list --json`: `reactionGroups`, `reviewRequests`, `reviews`, `statusCheckRollup` (#4628)
- `pr-list --search` and `search-issues --query` refuse a parenthesis without a partner, and `pr-list --search` also such a double quote (#4628)
- `search-issues` refuses an incomplete search result of GitHub (#4628)
