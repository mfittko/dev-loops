### Changed

- The shared pull request view read reads GitHub through gh-wire and starts `gh` only for the login; scripts with direct `gh` calls are unchanged (#4628)
- `view-pr.mjs` reads comments, reviews, files, commits and other fields outside the gh-wire field list with `gh` as before (#4628)
- A pull request read of the closing issues is refused past 100 issues (#4628)
- A pull request read with the status checks is refused when the head moves during the read (#4628)
