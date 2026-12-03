### Changed

- Fixer, judge, reviewer and coordinator work orders and the implementation brief carry one shared worker rule block, and the brief adds the accepted commit form (#3098)
- The fixer work order reads the `validation.paths` map instead of naming a JavaScript function, and the dev-loop package-root probes use `git` and `jq` (#3098)
