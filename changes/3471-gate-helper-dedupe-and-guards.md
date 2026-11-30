### Fixed

- The branch guard refuses with `worktree_list_failed` and a recovery when `git worktree list` fails, instead of passing (#3471)
- The commit-msg hook checks only the text above the scissors line, so `git commit -v` no longer refuses a diff that quotes `#<n>` (#3471)
- The Bash classifier no longer denies `git for-each-ref` as a poll loop, because a hyphenated word is not a loop keyword (#3471)
- The reject-close reply ends in one period when the judge rationale already ends in one (#3471)
