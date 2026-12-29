### Changed

- The `release` and `pages` commands run on one runner; an unknown option gives one `Unknown argument` text (#4622)
- `extract-changelog-section`, `render-article` and `build-packages` now refuse an unknown option (#4622)
- `render-article` and `build-packages` answer `--help` without writing files (#4622)
- `refine verify --issue` reads up to 100 sub-issues of a parent instead of 30, through the GitHub API client (#4622)
