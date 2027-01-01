### Changed

- The Copilot and pull request loop commands read the GitHub API directly, not through `gh` (#4628)
- `view-pr` refuses a field that it cannot read and lists the available fields. `files` is available (#4628)
- A pull request with more than 100 changed files now gives the loop all of them (#4628)
- A failed or timed-out compare read after the last Copilot review counts as an open change (#4628)
- At the Copilot review limit, `copilot-pr-handoff` exits 1 when it cannot read the facts that decide a reopen (#4628)
