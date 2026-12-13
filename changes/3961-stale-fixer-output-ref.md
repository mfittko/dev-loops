### Fixed

- A fixer whose work order pull went stale after its pushed fix can still write its `outputRef`, so `gate wait-for-units` completes; the stale pull grants no repository path (#3961)
- The fixer write hook deny text names each dropped grant and its reason (#3961)
