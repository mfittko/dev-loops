### Fixed

- The recorder hook allows read-only `grep`, `rg`, `sed`, `find` and `git log` on the recorder unless the text holds a nested-run atom such as `--exec`, quoted or not (accepted over-deny) (#3355)
