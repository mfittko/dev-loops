### Changed
- Startup, tracker, run inspection, the run viewer and core issue reads send API requests to GitHub and start `gh` only for the login; some refusal messages name a different read failure. (#4628)
- Removed exports: `LINKED_ISSUE_PR_QUERY`, `ISSUE_PARENT_QUERY`, `buildIssueParentGhArgs`, `buildSpecChangeFactsGhArgs` (#4628)
- `dev-loops` conflict resolution takes its base from the one open pull request of the branch in this repository, else `main`. (#4628)
- A proxy that Node does not use, a malformed `GH_HOST` or an unusable token ends startup, run inspection, the conflict base read and the linked pull request reads with its refusal. (#4628)
- The run viewer no longer sends a separate probe request; a rate-limited search shows the retry time from the search answer. (#4628)
