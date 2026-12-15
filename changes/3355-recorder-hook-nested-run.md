### Fixed

- The recorder hook no longer denies read-only `grep`, `rg`, `sed`, `find` or `git log` commands that name the recorder unless the command text also holds a nested-run atom such as `filter-branch` or `--exec`, quoted or not (an accepted over-deny), and it lists its accepted residuals (#3355)
