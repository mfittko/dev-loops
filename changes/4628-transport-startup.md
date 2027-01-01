### Changed
- Startup, tracker, run inspection, the run viewer and core issue reads now ask GitHub with API requests, not `gh` commands; some refusal messages name a different read failure. (#4628)
- `dev-loops` conflict resolution takes its base from the one open pull request of the branch in this repository, else `main`. (#4628)
- The run viewer no longer sends a separate probe request; a rate-limited search shows the retry time from the search answer. (#4628)
