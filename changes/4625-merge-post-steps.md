### Changed

- A change of the post-merge steps, the Gate evidence wait or the Copilot disposition module now needs the operator's hook diff approval. (#4625)
- `merge-pr` merges with the checked head. A refused write prints `merged:false`, a lost answer without a shown merge `merged:null`. A moved head or base asks for a new run. (#4625)
- A `merge-pr` refusal after an unreadable review request, compare or lookup of newer merges names the next command as the recovery. (#4625)
- `merge-pr` reads the merge state again before the write and refuses a blocked, behind, conflicting or unreadable state without a write. (#4625)
