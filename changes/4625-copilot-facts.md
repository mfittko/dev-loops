### Changed

- The loop commands now read the same Copilot facts for a pull request, so some results change (#4625)
- The request command and the gate detector now read the Copilot round signal and the current-head CI state (#4625)
- The request command and the gate detector no longer ask for a Copilot review on internal-only files (#4625)
- All loop commands now apply the Copilot round reset of a repeated draft gate (#4625)
