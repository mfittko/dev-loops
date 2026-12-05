### Fixed

- The base-merge resolver runs `node --check` on every `.mjs` file a merge changed and rolls the merge back on a parse error, such as a duplicate import binding from auto-merged import blocks (#3363)
