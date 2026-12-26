# 3600. A coordinator script run must resolve under a sanctioned script root

## Status

Accepted, 2026-12-23 ([issue 3600](https://github.com/mfittko/dev-loops/issues/3600)). Amends [ADR 0328](0328-shell-file-writes-denied-for-coordinators-and-workers.md) and [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md).

## Context

A coordinator wrote tracked files by running a throwaway script (issue 3395). Issue 2683 denies a coordinator script under the repository `tmp/`. A script under the system temp directory still passed.

## Decision

With `DEVLOOPS_COORDINATOR_READONLY=1`, the Claude Bash gate denies a coordinator that runs `node`, `bun` or `python` directly on a literal script path outside the sanctioned roots. The sanctioned roots are a repository that holds the script, outside that repository's `tmp/`, and the hook's toolchain root. The deny names these roots and the `dev-loops-run` route. Developers and fixers are unaffected.

## Ceiling

The hook covers only this direct form. It also applies where the existing classifier already resolves the interpreter head: behind a launcher word, in a `bash -c` payload or in a substitution. The check adds no detection for other routes. Every other route is guidance plus later review (`PURPOSE-DETERMINISTIC-FIT`), and gets no hook rule. The script word is the first non-flag word after the values of the known value flags, so a script behind another value flag is not detected.
