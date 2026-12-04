### Fixed

- The single-child join treats `headSha` as the terminal field of a fixer handoff, so it returns at once instead of after 10 unchanged seconds (#3777)
