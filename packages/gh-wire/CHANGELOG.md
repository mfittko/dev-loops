# Changelog of @dev-loops/gh-wire

## 0.1.0-pre.1

- First prerelease: the `WRITE_RESULTS` constant and the `WriteResult` type for the five results of a GitHub write.
- Repo slug functions (`isSafeRepoSegment`, `parseRepoSlug`, `parseRepoSlugParts`, `normalizeRepoSlug`, `tryNormalizeRepoSlug`, `repoSlugEquals`, `dedupeRepoSlugOptions`, `parseGitHubRemoteSlug`, `detectRepoSlug`) and the types `RepoSlug` and `RepoSlugOptions`.
- The child runner (`runChild`, `assertGhSuccess`) and the types `ChildResult`, `RunChild` and `RunChildOptions`.
- The `gh` helpers (`ghJson`, `ghGraphql`, `resolveOwner`, `parseJsonText`, `flattenPaginatedSlurp`, `ghCommandFailed`, the rate-limit and transport-error functions, `withSecondaryLimitBackoff`, `withGraphqlRateLimitWait`, `SECONDARY_RATE_LIMIT_BACKOFF_MS`).
- The call log (`ghSync`, `ghAsync`, `execFileSyncRecorded`, `spawnRecorded`, `recordGhCall`, `classifyGhCall`, `resolveGhCallLogPath`, `summarizeGhCalls`, `summarizeGhCallLog`, `GH_CALL_LOG_ENV`) and its types.
- The throttle (`acquireSlot`, `takeGhSlot`, `takeGhSlotSync`, `ghExecFileSync`, `configureGhThrottle`, `resolveMainRoot`, `resolveIntervalMs`, `resetThrottleCache`, `isUnpaced`, `DEFAULT_GH_MIN_INTERVAL_MS`, `SYNC_SLOT_TIMEOUT_MS`) and its types.
- The test-mode write guard (`assertGithubWriteStubbedInTestMode`, `isLiveExecutor`, `GH_STUB_ATTESTATION_ENV`).
- The git environment function `gitEnvNoDirOverrides`. It returns the environment without the inherited git repository, index and object store variables.
- The Octokit client (`createGitHubClient`, the types `GitHubClient` and `GitHubClientOptions`) with the `gh` login, shared pacing, call log, rate-limit refusal and test write guard, and `sendWrite` with the type `WriteOutcome`. It needs `@octokit/core`, `@octokit/plugin-paginate-rest` and `@octokit/plugin-retry`.
- The client refuses a request to another origin than its API root, because the token goes with every request.
- The review thread page loop `readThreadPages` and the type `ThreadConnection`. A page without `nodes` is an error with the recovery "Run the command again."
- Typed reads of a repository on the client: pull requests (list, commits, files, diff), issue comments, timeline, search, workflow runs and jobs, milestones, labels, releases, collaborators, branch protection, rulesets, the viewer and the rate limit, and the sub-issues of an issue (`listSubIssues`). A request ends after 60 seconds. A failed attempt of more than 10 seconds is not repeated.
- Typed CI reads (the check rollup and head of a pull request; check runs, statuses, check suites and workflow runs of a commit) and issue reads (`getIssue`, `listIssues`) with the field names of `gh`. `createGitHubClient` takes a `signal` as a deadline.
- The reads `listReviewThreads`, `listAllIssueComments` and `listPullRequestReviews`, and the fields `comments`, `files` and `reviews` of `getPullRequest`. A missing field or a cut list is an error.
- The pull request read `getPullRequest` with the field names of `gh pr view --json`, also the whole `statusCheckRollup`.
- Typed writes on the client: issues, pull requests (create, edit, state, draft, ready, merge), comments, replies, review threads, workflow reruns, milestones, sub-issues, labels and requested reviewers. Each is sent once. A lost answer is read back where a read can decide it.
- A rejected write has a reason of type `RejectReason`, and `unwrapWrite` turns a failed outcome into an error with `result` and `writeReason`. The reason `not requestable` marks a reviewer who cannot be requested. A partial or unknown result also has `recovery`, and its message ends with it.
