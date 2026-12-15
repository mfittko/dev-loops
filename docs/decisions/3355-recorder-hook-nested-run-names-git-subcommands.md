# 3355. The recorder hook nested-run check names git subcommands and anchors flags as whole words

## Status

Accepted — 2026-12-15 ([issue 3355](https://github.com/mfittko/dev-loops/issues/3355)).

Amends [ADR 0344](./0344-recorder-hook-judges-literal-spellings.md): the nested-run check narrows, and the hook names its accepted residuals.
## Context

The nested-run check in `classifyDecisionRecorderCommand` used a case-insensitive regex with loose flags. It denied read-only commands that name or quote the recorder: `grep -o`, `rg -o`, `rg -u`, `grep -x`, `rg -x` and `git log --diff-filter`. Each denial costs an agent a retry, and a subagent lane stops when no compliant form exists. `sed` and `find` on the recorder source were denied because they are not on the file-command list.

The bypass list from PR 3307 holds forms a text-only hook cannot judge. ADR 0295 names this ceiling, and ADR 0344 records that no gate reads the record-only kinds, so a forged `accept`, `exempt` or `defer` record is harmless. `approve merge` needs its own HMAC record (ADR 0315).

## Decision

The nested-run check matches flags case-sensitively and git subcommand names (`bisect run`, `submodule foreach`, `filter-branch`) case-insensitively, because a case-insensitive filesystem dispatches `git SUBMODULE foreach`. Each long option (`--exec`, `--pre`, `--extcmd`, `--ext-diff`, `--open-files-in-pager`, `--*-cmd`, `--upload-pack`, `--receive-pack`) matches as a whole word, so `--pre-glob` and `--exec-path` pass. The `--*-filter` atom becomes `filter-branch`. The short flags `-x`, `-u` and `-O` leave the check. `sed` and `find` join the file-command list.

Still denied: command and process substitution, `--exec`, `bisect run`, `-c key=value`, `alias.x=!`, `--pre`, `--extcmd`, `--ext-diff`, `git submodule foreach`, `git filter-branch`, `--open-files-in-pager`, `--*-cmd`, `--upload-pack`, `--receive-pack` and a `GIT_*=` or `*PAGER=` env prefix.

Accepted residuals, joined to the ceiling of ADR 0295 and ADR 0344:

- `git --config-env=alias.y=X y` with the command in an environment variable.
- A git alias stored by `git config alias.x '!...'` and run by a later command.
- A shell-built word such as `node $E`.
- The short exec flags `git rebase -x`, `git clone -u`, `git ls-remote -u`, `git grep -O` and `git difftool -x`.
- The `find` exec actions `-exec`, `-execdir`, `-ok` and `-okdir`.
- The GNU `sed` `e` command and `s///e` flag.
- An abbreviated git long option, because git accepts a unique prefix: `git rebase --exe '...'`, `--upload-pac=`, `--extc=` and `--open-files-in-pag` pass the whole-word anchors.

## Consequences

- A read-only `grep`, `rg`, `sed`, `find` or `git log` that names or quotes the recorder passes for every actor, unless its text also holds a nested-run atom, quoted or not (for example `filter-branch`, `submodule foreach`, `bisect run` or `--exec`). The hook denies that command. This over-deny is accepted, because the nested-run check runs on the raw segment before quotes are judged. A caller can search with a pattern such as `filter.branch` instead.
- Each residual either builds the command at run time or belongs to a ceiling class that ADR 0295 names. An agent can forge a record-only decision through one. The forgery is harmless while no gate reads those kinds.
- The first gate that reads a decision record must authenticate the record in the same change (ADR 0344).
- No new matcher is added. The hook is not an execution sandbox.
