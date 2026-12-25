# 3786. The merge owner deny skips data heredocs

## Status

Superseded by [4533](4533-read-refusals-merge-name-check-judge-search-harness-recovery.md) — 2026-12-25 ([issue 4533](https://github.com/mfittko/dev-loops/issues/4533))

Amended by [3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md): the data-heredoc exemption ends for the merge check. A data heredoc or a commit message that names the script is denied.

## Context

ADR 3727 denies every heredoc whose body names `merge-pr.mjs`, so a data heredoc into `cat`, `tee` or `jq` that only mentions the script is denied. Each denial costs a retry, and the command does not run the script.

## Decision

A heredoc body that names the script is not walked as a command when it is a data heredoc. The segment head is `cat`, `tee` or `jq`, the segment is not piped into another command, and `dataHeredocs` classifies the body as data. A second host is a `cat` heredoc inside the one text-flag substitution of one root `git commit` segment (`git commit -m "$(cat <<'EOF' ... EOF)"`), under the conditions `dataHeredocs` states: the substitution is the value of `-m`, `--message`, `--body`, `--title` or `--notes`, it holds exactly one `cat` segment that writes no file and holds no substitution, and the commit segment has no env-assignment word, no `-c`/alias override and is not piped onward. That classification is the rule `commandContainsInlineInterpreter` uses: the command is that one segment, the heredoc is closed, and its delimiter is quoted or its body holds no `$(` or backtick. Every other heredoc that names the script stays denied, including `cat <<'EOF' | bash` and `bash <<'EOF'`.

`sed` stays out of the read-only list per [ADR 3812](3812-merge-owner-deny-names-read-tool.md). Every `sed` form that names the script stays denied, and the Read tool is the read path.

## Consequences

A data heredoc that names the script, whether in a `cat`, `tee` or `jq` segment or in a `cat` heredoc inside a `git commit` text-flag substitution, no longer costs a retry. A heredoc piped onward, a heredoc read by another command and a heredoc in a multi-segment command stay denied. The deny reason of ADR 3812 is unchanged.

A file that a data heredoc writes (`cat > f <<'EOF'`, `tee f <<'EOF'`) and that a later call runs is not caught, the same as a file written with the Write tool. A script name built at run time stays a ceiling too.
