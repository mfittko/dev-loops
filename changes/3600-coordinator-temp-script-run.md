### Changed

- The Claude Bash gate denies a coordinator that runs `node`, `bun` or `python` directly on a script outside a repository checkout and the toolchain root, or under a repository `tmp/`; run scripts through `dev-loops-run` (#3600)
