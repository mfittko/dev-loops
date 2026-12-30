### Changed

- `pr create` refuses an unsupported option or positional argument with exit 2 before any write and lists the supported options (#4622)
- The other pull request commands run on the command runner; a refused unknown option names its recovery (#4622)
- These commands refuse `--help=<value>`, `--help` ends option parsing, and a repeated single-value option uses its last value (#4622)
