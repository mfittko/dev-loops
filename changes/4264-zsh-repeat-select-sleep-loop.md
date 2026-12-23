### Fixed

- The wait-loop deny now blocks zsh `repeat`, `select` and `foreach` loops that sleep (#4264)
- The wait-loop deny now blocks zsh word-list and arithmetic short loops that sleep, such as `for x ($l) sleep 1` and `for ((;;)) sleep 1` (#4267)
