### Changed

- A finding comment now records the judge disposition in a hidden field behind its marker; comments without the field read as before (#4660)
- A finding marker that cannot be read no longer counts as closed: the close pass names the comment and the next command (#4660)
- A review header marker or a visible `### Gate review:` header quoted in the middle of a line no longer folds a review as outdated (#4660)
- `@dev-loops/core/github/copilot-helpers` no longer exports the parsers and summarizers of the `Gate review` comment; import them from `@dev-loops/core/github/gate-verdict-comment` (#4660)
