### Changed

- The loop commands read the same Copilot facts, so some results change. The request command and the gate detector read the round signal and the CI state of the current head, and request or ask for no Copilot review on internal-only files. A second CI read that fails keeps the rollup status there. The hand-off advises no request on internal-only files, also on a `--watch-status` readback. The loop state, the hand-off, the monitor and the request command apply the round reset of a repeated draft gate (#4625)
