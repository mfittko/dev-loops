### Changed

- A PR that changes the module of the post-merge steps, of the Gate evidence wait or of the Copilot disposition now needs the operator's hook diff approval, as a change of the merge command does. (#4625)
- `merge-pr` merges with the gh-wire write and the checked head. A refused merge write prints the refusal JSON with `merged:false`, and `merged:null` when GitHub's answer was lost and the pull request does not show the merge. A moved head or base names a new run of `merge-pr` as the recovery. (#4625)
- A `merge-pr` refusal after an unreadable review request, compare or lookup of newer merges names the next command as the recovery. (#4625)
- `merge-pr` reads the merge state again directly before the merge write and refuses a blocked, behind, conflicting or unreadable state without a write. (#4625)
