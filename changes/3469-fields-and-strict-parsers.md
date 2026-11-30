### Changed

- `--fields` now prints the requested fields in every script that accepts it, including `view-issue`, `view-pr` and `list-issues`; before, 110 scripts ignored it and printed full JSON (#3469)
- Six wrappers that post issues, comments, reviews or replies validate `--jq` and `--fields` before their first gh call, so a late output error cannot post a duplicate (#3469)
- `generate-config-schema.mjs` accepts only `--check` and `--help`; a mistyped `--chek` exits 1 and leaves the schema unchanged (#3469)
- `create-label`, `judge-pass`, `bump-version`, the `detect-*` scripts and the other scripts of the 3469 bundle reject unknown, stray and valueless flags, and accept `--flag=value` (#3469)
- `resolve-validation` accepts `--profile=<value>`, and `judge-pass --help` exits 0 (#3469)
- `fetch-ci-logs` exits 2 for a `--jq` path that matches no field, where it printed `null` with exit 0 before (#3469)
- `audit-pi-session` and `audit-gate-evidence` exit 1 on every usage error; `steer-loop <subcommand> --help` prints help without reading the trust config (#3469)
