# 3786. The merge owner deny reads sed and data heredocs as reads

## Status

Accepted — 2026-12-06 ([issue 3786](https://github.com/mfittko/dev-loops/issues/3786)). Amends [ADR 3727](3727-merge-owner-deny-matches-shell-words.md).

## Context

ADR 3727 denies every segment that names `merge-pr.mjs` unless its command word is on a read-only allowlist. The allowlist lacks `sed`, so a `sed -n 1,20p scripts/github/merge-pr.mjs` read is denied. ADR 3727 also denies every heredoc whose body names the script, so a data heredoc into `cat`, `tee` or `jq` that only mentions the script is denied. Each denial costs a retry, and neither command runs the script.

## Decision

`commandRunsMergeScript` treats `sed` as a read-only tool when no flag of the segment is an in-place flag. The matcher is `SED_IN_PLACE_RE`, the same one `shellWriteTargets` uses for `sed -i`.

A heredoc body that names the script is not walked as a command when it is a data heredoc. The segment head is `cat`, `tee` or `jq`, the segment is not piped into another command, and `dataHeredocs` classifies the body as data. That classification is the rule `commandContainsInlineInterpreter` uses: the command is that one segment, the heredoc is closed, and its delimiter is quoted or its body holds no `$(` or backtick. Every other heredoc that names the script stays denied, including `cat <<'EOF' | bash` and `bash <<'EOF'`.

## Consequences

A read with `sed -n` and a data heredoc that names the script no longer cost a retry. A `sed -i` edit of the script, a heredoc piped onward, a heredoc read by another command and a heredoc in a multi-segment command stay denied. The deny reason of [ADR 3812](3812-merge-owner-deny-names-read-tool.md) is unchanged.

The allowlist is still not a proof of read-only behaviour. GNU sed has an `e` command that runs a command and a `w` command that writes a file, so `sed -n 'w out' scripts/github/merge-pr.mjs` passes. This ceiling sits next to the existing `rg --pre` ceiling. Neither is closed here. A file that a data heredoc writes (`cat > f <<'EOF'`, `tee f <<'EOF'`) and that a later call runs is not caught, the same as a file written with the Write tool. GNU sed's abbreviated `--in` and `--in-pl` forms of `--in-place` are read as read-only. A script name built at run time stays a ceiling too.
