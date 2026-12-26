# 4257. An absolute script path selects the toolchain root

## Status

Accepted, 2026-12-21 ([issue 4257](https://github.com/mfittko/dev-loops/issues/4257)).

Amends [ADR 3920](./3920-main-worktree-decides-the-toolchain.md): the script path can select the toolchain root under the same trust rule, and `--repo-root` then sets only the cwd.

Amended by [4612](./4612-npm-package-holding-the-launcher-is-the-installed-package.md): the installed package can be the npm package that holds the launcher.

## Context

The fixer role template names its guards, scanner, CI wait, verifier and CI re-run as `node <emitting-root>/scripts/...` with the mutation worktree as cwd. A Claude Bash call cannot set its cwd without a `cd` prefix, which `WORKTREE-SCRIPT-LAUNCHER-CWD` forbids. The launcher `.claude/bin/dev-loops-run` rejected every absolute script path, so a fixer fell back to plain `node`.

## Decision

1. The launcher accepts an absolute script path when its real path is a file inside the installed package `<pluginRoot>/node_modules/dev-loops` or inside a checkout that the trust rule of ADR 3920 honors. It tests the installed package first, then walks up from the directory of the real path.
2. That root is selected independently of `--repo-root` and of the working directory. `--repo-root` sets only the cwd of the script.
3. Any other absolute path is refused with exit 2, and the refusal names the recovery.
4. A relative script path resolves as before (ADR 0117, as amended by ADR 0124 and ADR 0285). `dev-loops-run --repo-root <checkout> <script>` stays the only named launcher form (ADR 0285).

## Rejected alternatives

- Name the relative form in the fixer template. In a dev-loops PR worktree the guards and the secret scanner would then run from PR content.
- Name the emitting root as `--repo-root`. The guards would then read the git state of the toolchain.
- Add a `--cwd` flag. The absolute path already names the root.
- Accept an absolute path only inside the root that the cwd walk-up resolved. The self-hosting fixer case would stay refused.

## Consequences

An absolute path into a main worktree runs that worktree's script from a linked worktree. Any file below an honored checkout runs when the caller names it by absolute path, including files under `tmp/`, under `node_modules/` and in a nested worktree of another repository. A relative path from that checkout already reaches the same files.
