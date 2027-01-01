### Fixed

- `gates` prints the `requireCi` value that the pre-approval gate uses instead of `true (always enforced)` (#4808)
- A head without a usable CI result now names one wait, then the choice of the operator and the four settings (#4808)
- The merge refusal for a head without checks names `merge.requireCi: false` and `validation.mode: local` (#4818)
