# Worktree usage guidance

Canonical owner for local worktree usage guidance in `dev-loops`.

## Purpose and scope

Keep local mutation work isolated and easy to clean up: where worktrees live,
create-or-reuse plus provisioning (`ensure-worktree.mjs`), dependencies, and
post-merge cleanup (`cleanup-worktree.mjs`).

## Canonical location and naming

<!-- rule: WORKTREE-CANONICAL-PATH -->
`WORKTREE-CANONICAL-PATH`: Loop-owned worktrees MUST live at the namespaced path
`tmp/worktrees/dev-loops/<kind>-<number>` — e.g. `tmp/worktrees/dev-loops/issue-909`,
`tmp/worktrees/dev-loops/pr-908` — with **no branch suffix**, so the path is
recomputable from the issue/PR number alone. Work with no issue or PR uses
`tmp/worktrees/dev-loops/<slug>`, where the slug matches
`^[A-Za-z0-9][A-Za-z0-9._-]*$`. `resolveWorktreePath({ repoRoot, kind,
number })` or `resolveWorktreePath({ repoRoot, slug })` in
`packages/core/src/loop/handoff-envelope.mts` is the sole resolver for
create, provision, and cleanup.

This acquisition naming rule does not rename an existing PR checkout. Handoff
binding verifies the live PR's repository/head branch against registered isolated
checkouts, so an existing `issue-<number>` checkout can remain the PR's cwd.
It carries PR-body authority only when the existing refinement owner validates
the same live PR payload; the directory name supplies no spec authority.
The `ui_review` strategy retains its provisioning owner instead: it creates or
reuses the canonical PR checkout, checks isolation and detaches at the PR head.
Its handoff does not require an existing branch checkout before provisioning or
on detached resume.
See [Workflow Handoff — Derivation Contract](./workflow-handoff-contract.md#authoritative-sources).

- The `dev-loops/` namespace marks loop-owned worktrees, so cleanup never
  touches a hand-made `tmp/worktrees/my-experiment`.
- Do not use ad hoc locations such as `tmp/copilot-loop/`, repo-root
  `worktrees/`, and `/private/tmp/...` for normal repository worktree usage.

## Lifecycle automation

The two entrypoints below are the DEFAULT path for **create + provision** and
**post-merge cleanup**; raw `git worktree add` / `git worktree remove` are the
underlying mechanism.

### Create (or reuse) + provision: `ensure-worktree.mjs`

<!-- rule: WORKTREE-CREATE-PROVISION -->
`WORKTREE-CREATE-PROVISION`: Creating or reusing a loop-owned worktree MUST use
this lifecycle entrypoint. It resolves the canonical namespaced path and
best-effort runs `git fetch --prune` for every candidate remote (the one
`--base` names, then `origin` when it differs) on the create path and on a
reuse ON A LOCAL BRANCH; a DETACHED reuse fetches nothing. It creates the
worktree if absent or reuses the one at that exact path (idempotent; a
different branch at the path is reported as a conflict, never clobbered), then
provisions it (below) in the same step:

```sh
node <dev-loops-package-root>/scripts/loop/ensure-worktree.mjs --repo-root <p> (--issue <n> | --pr <n> | --slug <name>) \
  [--branch <name>] [--base <ref, default the repo's auto-detected default branch>]
```

Use `--slug <name>` for work with no issue or PR. The default branch is `<name>`.

With `--pr <n>` and no `--branch`, the CLI reads the PR head branch from GitHub and
uses it as the branch. A lookup failure (including an origin that names no GitHub
repository) exits 1 and names the recovery, `--branch <head branch>`. The library
`ensureWorktree({ pr })` keeps its `pr-<n>` default. A worktree that an earlier run
left on `pr-<n>` conflicts with the head branch. Recover with
`dev-loops-run --repo-root <checkout> scripts/loop/cleanup-worktree.mjs --repo-root <checkout> --pr <n>`,
then re-run.

Branch resolution on the create path is three-way, reported via `branchOrigin`:
an existing local branch is re-attached (`reused-local`); otherwise the first
candidate remote (same priority order as the fetch) that has a same-name branch
is checked out as a new local branch tracking that remote's tip
(`tracked-remote`; upstream is the remote branch, never base); otherwise the
branch is created off the resolved base (`created-from-base`). A DETACHED reuse
(e.g. `ui-review`'s pinned-PR-head worktrees) reports
`branchOrigin: "reused-detached"`. When a local branch and a candidate remote's
same-name branch have forked, the result carries a `diverged: { remoteRef,
local, remote }` report on both paths instead of picking a side. A
`--single-branch` clone lacks remote-tracking refs for other branches, so an
unfetched remote branch can still fall through to `created-from-base`.

It prints `{ ok, path, created|reused, base?, branchOrigin, diverged?, baseSync?,
fetchDegraded?, provision: { actions, summary }, deps?, warning?, guard }`. `base` appears only on
create; `provision` is the full `provisionWorktree()` result; `fetchDegraded: true`
means at least one candidate remote's fetch failed, so branch resolution used the
refs already present. On a local-branch reuse (both reuse sites), a branch that is
behind the resolved base and has no commits of its own is fast-forwarded to the base,
and `baseSync: { base, behind, ahead, fastForwarded: true }` reports it. A branch with
commits of its own, a branch whose same-named remote branch has commits the base lacks,
or a refused fast-forward stays unchanged and reports `fastForwarded: false`. `baseSync`
is absent when the branch is not behind the base, or when the base cannot be compared (one WARN line). A broken settings file of the main checkout is a hard error that ends the command before the worktree exists. Provisioning is fail-soft; a `git worktree add` failure is
a hard error. When a `bun.lock` or `pnpm-lock.yaml` exists, a newly created worktree first runs a frozen install inside it (`WORKTREE-DEPS-ISOLATED`) and reports `deps: { ok, ran, reason?, exitCode?, stampWritten? }`; this install runs no lifecycle script of PR content on the operator's machine. A failed install never fails the worktree (`WORKTREE-DEPS-ISOLATED`). A reused worktree reruns the install when the fingerprint of the lockfile (`bun.lock`, else `pnpm-lock.yaml`), the root `package.json` and `packages/*/package.json` differs from `node_modules/.dev-loops-deps-stamp`, and reports `deps` only when the install ran. `resolve-pr-conflicts` applies the same check after a base merge and reports `deps` on its result when the install ran. `stampWritten: false` means the stamp could not be written. `warning: { code: "dirty_after_provision", paths }` appears when `git status --porcelain` is non-empty after provisioning, which on reuse includes pre-existing uncommitted changes; list those paths before starting work.

`guard` is the default-branch guard's install result for the primary checkout
(`{ ok, installed, refreshed, skipped, defaultBranches?, reason? }`),
present on both paths. Installing it is best-effort and never fails the worktree.
`guard.ok: false` means the install refused entirely (nothing written); see
[Default-branch guard](#default-branch-guard) for the refusal and no-op paths.

### Auto-provisioning (`.devloops` `worktree` section)

`ensure-worktree.mjs` invokes this automatically; `provision-worktree.mjs` is
available standalone for re-provisioning an existing worktree.

A fresh worktree contains only tracked files. Configure which gitignored runtime
files (a config file, a large read-only dataset) to bring in from the main
checkout:

```yaml
# .devloops
worktree:
  entries:
    - path: config/app.yml           # mutable → copied (isolated per worktree)
      mode: copy
    - path: .env.test
      mode: copy
    - path: 'config/*.local.yml'     # glob patterns supported
      mode: copy
    - path: data/large-dataset       # large/read-only → symlinked (no duplication)
      mode: link
```

- Entries are `{ path, mode }`; `path` is a repo-relative **literal path or glob
  pattern** (native `fsp.glob`) — a directory (literal or matched) recurses.
- `mode: copy` → `fs.cp` (recursive), isolated per worktree — use for files a run
  may write to. `mode: link` → **absolute** symlink into the main checkout, shared
  across worktrees — use **only for read-only data** (a symlinked dir is one
  underlying directory; never link anything a run mutates).
- Sources resolve against the main checkout, never cwd. Every resolved path must
  resolve **inside** the main checkout or it is rejected with a log line
  (path-traversal guard).
- **Fail-soft:** a missing source or an empty glob logs one warning and continues
  — a bad entry never aborts init. A broken settings file of the main checkout refuses before any copy or link. Idempotent on worktree reuse.
- **Opt-in:** empty/absent by default; no baked-in file list.
- In a dev-loops checkout (`package.json` name `dev-loops` plus `agents/`), provisioning also renders `.pi/agents` from the worktree's own `agents/` and reports a `mode: "render"` action that the summary does not count. It skips the render, with a `mode: "skip"` action, when the branch still tracks `.pi/agents` (decision record 0173).
- **Not for `node_modules`:** `ensure-worktree` installs them from `bun.lock` or `pnpm-lock.yaml` in a newly created worktree, and in a reused worktree when the dependency fingerprint changed (`WORKTREE-DEPS-ISOLATED`).

Run manually with:

```sh
node <dev-loops-package-root>/scripts/loop/provision-worktree.mjs --worktree-path <p> --repo-root <p>
```

### Default-branch guard

<!-- rule: WORKTREE-DEFAULT-BRANCH-GUARD -->
`WORKTREE-DEFAULT-BRANCH-GUARD`: `ensure-worktree.mjs` also best-effort
installs `pre-commit`/`pre-merge-commit`/`pre-push` hooks into the primary
checkout's shared common hook directory, refusing a commit (plain or via
`git merge`, which git runs `pre-merge-commit` for, not `pre-commit`) on a
guarded branch, or a push to one (including via an explicit refspec such as
`HEAD:main` from a feature branch). The hooks guard the repo's OWN default
branch only (git's advertised `origin/HEAD`, resolved fresh on every install from
`origin`). `--base` selects the start point of a new worktree and never adds a
guarded branch, so a `.devloops` `workflow.baseBranch` that differs from
`origin/HEAD` is not guarded. Linked worktrees run the same hooks, but a
worktree's own branch is normally not the guarded name. Override for a
sanctioned reconcile with `DEVLOOPS_ALLOW_MAIN=1 <command>`. A reconcile push with the override is the operator's. `MAIN-AGENT-ORCHESTRATOR-PUSH` denies it to the main agent, and `WORKTREE-SUBAGENT-PUSH-GUARD` already denies it to subagents.

This is **not an unconditional guarantee**. The `guard` result reports each
path that leaves a hook unable to fire. Refused entirely (`guard.ok: false`,
nothing written):

- `core.hooksPath` is already configured to point elsewhere: installing into
  `$GIT_DIR/hooks` would never run.
- The resolved DEFAULT branch name is not shell-safe (contains a character
  the generated hook's own shell would expand).
- `gitDir` does not resolve to a real git directory, or the installer itself
  fails (e.g. `git` unavailable, `repoRoot` not a git checkout).

Installed but with reduced coverage (`guard.ok: true`):

- A pre-existing hook (from another tool, or hand-authored) already occupies
  one of the guarded slots: that hook is never clobbered, and the slot is
  reported `skipped` — a guarded branch is unenforced for that hook.
- `origin/HEAD` is unset or names a branch with no remote-tracking ref
  (`refs/remotes/origin/<branch>`) at install time, and no earlier install
  recorded a default: the hooks install inert (`guard.defaultBranches: []`)
  rather than guess a branch to protect. Recover with
  `git remote set-head origin --auto`, then run `ensure-worktree` again.
- `git rebase` runs neither `pre-commit` nor `pre-merge-commit`, so a rebase
  that moves a guarded branch is not caught.

The guard is defense-in-depth, not a substitute for `WORKTREE-DEFAULT-USE`'s
mandate to address git operations explicitly (below).

### Commit-message contract guard

<!-- rule: WORKTREE-COMMIT-MSG-GUARD -->
`WORKTREE-COMMIT-MSG-GUARD`: `ensure-worktree.mjs` also best-effort installs a
`commit-msg` hook into the same common hook directory as the default-branch
guard above (reported separately, as `commitMsgGuard` in the result, since it
guards message CONTENT rather than a branch). It enforces the commit-message
contract at commit time instead of leaving it to agent discipline:

- A bare non-issue `#<digits>` enumeration is rejected — GitHub auto-links it
  to an unrelated issue/PR when rendered. A genuine `Closes #N` / `Fixes #N`
  / `Refs #N` reference is allowed, including its trailer colon form
  (`Closes: #N`).
- The subject must be conventional-commit form `type(scope): summary` (type
  one of `feat`/`fix`/`chore`/`docs`/`test`/`refactor`/`revert`/`perf`/
  `style`/`ci`/`build`).
- A default, unedited merge message (`Merge branch '...'`, `Merge
  remote-tracking branch '...'`, `Merge pull request #...`, `Merge tag
  '...'`), a default `git revert` message
  (`Revert "..."`), or a `git commit --fixup`/`--squash` autosquash subject
  (`fixup! ...` / `squash! ...`) is exempt — each is git/tooling-generated,
  not operator-authored prose.
- A merge commit uses git's default subject. An agent never hand-writes a
  merge subject.
- A per-commit waiver line (`dev-loops:commit-msg-guard:allow`) skips every
  check above for a deliberate exception. The waiver is operator-only: an
  agent-authored commit never carries the waiver line.

Same refusal/degraded-coverage shape as the default-branch guard (a
pre-existing `commit-msg` hook is never clobbered; `core.hooksPath` pointing
elsewhere refuses the install) — see `installCommitMsgGuard` in
`packages/core/src/loop/commit-msg-guard.mts`.

### Wrong-checkout file-mutation guard

<!-- rule: WORKTREE-WRONG-CHECKOUT-GUARD -->
`WORKTREE-WRONG-CHECKOUT-GUARD`: under the Claude harness, the PreToolUse
`Edit`/`Write`/`NotebookEdit` hook (`.claude/hooks/pre-tool-use-write-guard.mjs`, deciding via
`decideWorktreeCheckoutGuard`) refuses a file mutation that would land on the
MAIN checkout while a worktree cycle is active. The "active worktree" is the
one CONTAINING the call context's `cwd`. A write is refused when cwd sits inside
a listed worktree and the target resolves to a non-gitignored file in the main
checkout (`git check-ignore`, so a new untracked source file is caught too); the
refusal names the worktree-local path to use instead. This guard is ALWAYS ON:
it runs in-process on every `Edit`/`Write`/`NotebookEdit` and needs no hook install. It is the
tool-call-time counterpart to the commit-time
`pre-commit-branch-guard.mjs --block-main-checkout` check.

- A legitimate in-worktree edit passes untouched.
- A gitignored/scratch path (a main-checkout `tmp/` file, `/tmp`, another
  worktree's file, anything outside the repo) passes.
- When the main target's tracked status cannot be determined (e.g.
  `git check-ignore` errored), the hook fails SAFE: it treats the target as
  tracked and refuses.
- Override a deliberate main-checkout edit during an active cycle with
  `DEVLOOPS_ALLOW_MAIN=1 <command>`, the same override the default-branch
  guard uses.

### Post-merge cleanup

<!-- rule: WORKTREE-CLEANUP -->
`WORKTREE-CLEANUP`: After a successful merge, the canonical worktree MUST be
removed via this entrypoint, which resolves the path through the shared
resolver or, with `--branch`, selects the linked worktree that has the branch
checked out at the merged head, runs `git worktree remove` + `git worktree prune` from the
main checkout, and MUST NOT touch any path outside `tmp/worktrees/dev-loops/`.
The `--issue`, `--pr` and `--path` selectors run `git worktree remove --force`. The automated
`--branch` removal runs without `--force`, so git refuses a dirty, untracked or
locked worktree and the cleanup reports a skip:

```sh
node <dev-loops-package-root>/scripts/loop/cleanup-worktree.mjs --repo-root <p> (--issue <n> | --pr <n> | --path <p> | --branch <name> [--head-sha <sha>])
```

Git errors are logged but never fatal, so cleanup can't break a
merge-completion flow. `--branch` selects the linked worktree under the
namespace that has the branch checked out. `--head-sha` removes it only when
its HEAD equals that SHA. A worktree that holds any file under
`tmp/gate-findings/` is skipped. With `--branch`, a worktree with uncommitted
changes (tracked or untracked, not gitignored) is skipped too.

`merge-pr.mjs` runs this cleanup itself after a confirmed merge, keyed on the
merged head branch and head SHA. It skips the cleanup when its own cwd or
script file is inside the worktree. Run the command above manually only as the
fallback when that step reports a skip or an error. The command deletes no
branch, so after it removes the worktree, run
`git update-ref -d refs/heads/<branch> <merged-head-sha>` from the main checkout.

The `merge-pr.mjs` step also deletes the local head branch, only when no
worktree (the main checkout and worktrees outside the namespace included) has it
checked out and its tip is still the merged head SHA. A kept branch is reported
under `branch`. GitHub's "Automatically delete head branches" setting deletes
the remote head branch. Without that setting, the next slice tracks the old
remote branch until an operator deletes it.

## Default rule: use a worktree for mutating local work

<!-- rule: WORKTREE-DEFAULT-USE -->
`WORKTREE-DEFAULT-USE`: Non-trivial local edits, PR follow-up, or
delegated/parallel work MUST use a dedicated git worktree, not the main
checkout. The default base is the repo's auto-detected default branch
(`origin/HEAD`, else `main`/`master` — `origin/main` only on a repo whose
actual default is `main`; the tooling fetches candidate remotes first,
best-effort, and honors an explicit `--base` override). The main checkout is
reserved for inspection, control, and lightweight status checks.

A shell's working directory can reset silently. Every mutating git command (`add`, `commit`, `push`, and any command
that reads or writes files) MUST address the tree explicitly rather than rely
on cwd: `git -C <absolute-worktree-path> ...` for git, and absolute paths for
test/build commands. The [default-branch guard](#default-branch-guard) above
is defense-in-depth for exactly this slip, not a substitute for it — the
guard has documented no-op paths; addressing the tree explicitly does not.

## Agent shell commands

<!-- rule: WORKTREE-NONINTERACTIVE-FILE-OPS -->
`WORKTREE-NONINTERACTIVE-FILE-OPS`: an agent MUST copy, move and delete files with `command cp -f`, `command mv -f` and `command rm -f`. All agents must keep hook paths out of shell commands, including searches and staging. Inspect these files only through permitted native read tools. A lane commits hook files and merge wrapper edits with its change and stages them with `git -C <worktree> add -A`; the operator approves the final hook diff before the merge (`HOOK-DIFF-ASK-APPROVAL`). A subagent may read, search and test the merge wrapper and never runs it, `--check` included. For other searches, use the tool and form permitted by the active role and harness. Follow `OPS-POLICY-HOOK-DENIAL-RECOVERABLE` for a marked policy denial. Use a scoped commit subject and omit coauthor trailers in every agent commit. Agents never force-push.

An operator shell may alias `cp`, `mv` and `rm` to their interactive `-i`
forms. An interactive prompt hangs an agent shell. The `command` prefix skips
the alias, and `-f` skips the prompt. A dispatch to an editing worker cites
this rule by ID.

<!-- rule: WORKTREE-SCRIPT-LAUNCHER-CWD -->
`WORKTREE-SCRIPT-LAUNCHER-CWD`: an agent MUST run a dev-loops script as `dev-loops-run --repo-root <checkout> scripts/<path>`; `--repo-root` runs the script with cwd `<checkout>`, so no `cd <checkout> &&` prefix is named. A dispatched pull line is exempt in its plain form (`dev-loops-run scripts/github/pull-work-order.mjs <id>`) and in its root form (`dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <id>`), and runs exactly as dispatched. The judge decision-check line (`dev-loops-run scripts/loop/check-judge-decision.mjs --file <path>`) is exempt the same way. The operator decision recorder runs bare from the main checkout, because the Bash hook denies its `--repo-root` spelling until the mid-pattern ask match is verified live (ADR 0295). In the absolute script path form `dev-loops-run --repo-root <checkout> <absolute script path>`, the script path selects its own root and `--repo-root` sets only the cwd. That root is the installed package, or the first honored dev-loops checkout (`CLI-CHECKOUT-DELEGATION`) above the real path of the script; a script outside both is refused.
Each Bash call may start in another checkout, and the working directory does
not persist between calls. A standalone `cd <checkout>` call followed by a
separate `dev-loops-run` call therefore runs the scripts of whichever checkout
the second call starts in. In the `--repo-root` form with a relative script
path, the launcher resolves the toolchain from `<checkout>` when it is a
dev-loops source checkout, and runs the script with cwd `<checkout>`. A dispatched pull line runs exactly as
dispatched and is never prefixed with `cd`. `GATE-EXEC-NO-CWD-DEPENDENCE` in the
[Gate Review Sub-Loop Contract](./gate-review-sub-loop-contract.md) stays the
reviewer-specific rule and cites this one.

The launcher is for dev-loops scripts only. A relative path selects a dev-loops
script, also when the other repository holds a file with the same name. Run a
script of another repository through its package script or test runner, with the
directory option of its package manager in the `=` form, for example
`pnpm --dir=<checkout> run <name>`. When neither runs the script, add a package
script if your order covers `package.json`. Otherwise name the missing entry in
your report and continue.

A command keeps its `.mjs` name. A source tree may hold the file of a script as `.mts`, and `cli/index.mjs` then runs that file. Contributors use Node 24.3 or later, because Node 24.0 to 24.2 print a warning on stderr for a `.mts` command.

## Create or reuse flow

**Default:** run `ensure-worktree.mjs` (`WORKTREE-CREATE-PROVISION`, above),
then do the local editing, validation, commit, and PR follow-up work from that
worktree:

```sh
node <dev-loops-package-root>/scripts/loop/ensure-worktree.mjs --repo-root <p> --issue <n>
```

**Underlying mechanism** (use directly only when the entrypoint is
unavailable): `git fetch --prune origin` (and any other remote `--base`
names), check `git worktree list`, then pick ONE of the three branch
resolutions the entrypoint automates (see `branchOrigin` above):

- existing local branch: `git worktree add tmp/worktrees/dev-loops/<kind>-<number> <branch>`
- existing same-name remote branch on any candidate remote:
  `git worktree add -b <branch> --track tmp/worktrees/dev-loops/<kind>-<number> <remote>/<branch>`
- neither: `git worktree add -b <branch> tmp/worktrees/dev-loops/<kind>-<number> origin/<auto-detected-default>`
  (e.g. `origin/main`, or `origin/master` on a repo whose actual default is `master`)

Never fork off base when a same-name remote branch exists; that drops the
branch's commits.

## Dependency and install expectations

<!-- rule: WORKTREE-DEPS-ISOLATED -->
`WORKTREE-DEPS-ISOLATED`: A worktree's dependencies MUST NOT be assumed present
or valid from the main checkout's `node_modules`; run the repository-pinned
frozen install inside the worktree whenever it needs dependencies. With a `bun.lock` that is the
Bun 1.4.1 command `bun install --frozen-lockfile --ignore-scripts`. With a `pnpm-lock.yaml` and no
`bun.lock` it is `CI=true COREPACK_ENV_FILE=0 pnpm install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile`,
plus `--ignore-workspace` when the worktree has no `pnpm-workspace.yaml` of its own. `ensure-worktree` does this for a newly created worktree and for a reused worktree whose dependency fingerprint changed, and `resolve-pr-conflicts` does it after a base merge, all fail-soft and reported as `deps`. The install passes `--ignore-scripts` (and for pnpm `--ignore-pnpmfile`), so this install runs no lifecycle script or `.pnpmfile.cjs` of PR content on the operator's machine. A repository that needs its `.pnpmfile.cjs` or a workspace build has a manual step: the lane runs it in the worktree after `ensure-worktree`. If the frozen install reports manifest/lockfile drift,
fix and commit the lockfile deliberately rather than weakening the frozen mode.
`scripts/run-bun-test.mjs` refuses to start a test run when `@dev-loops/core` or `@dev-loops/gh-wire` does not
resolve to that checkout's own `packages/core` or `packages/gh-wire` (walking up from the checkout root like
node, and for `@dev-loops/gh-wire` also from `packages/core`): `worktree_core_unresolved` when nothing resolves and `worktree_core_escapes` when it
resolves elsewhere, typically the main checkout's copy. Fix with
`bun install --frozen-lockfile --ignore-scripts` in the worktree.

The worktree dependency installs that dev-loops starts itself (the worktree install, the `ui_review` provision install, which the usability study also uses, and the lockfile command of `resolve-pr-conflicts`) get the same filtered environment as a declared validation command. The filter removes every variable whose name contains `token`, `secret`, `password`, `passwd`, `credential`, `apikey` or `api_key` (in any letter case), every `GH_*`, `GITHUB_*` and `npm_*` variable (`npm_config_registry` included) and the Git repository pointers. An operator who needs some of them in an install, for example for a private registry, names them, comma-separated, in `DEV_LOOPS_INSTALL_ENV` in the shell:

```sh
export DEV_LOOPS_INSTALL_ENV=NPM_TOKEN
```

A named variable is visible to the package manager and to every script that the install runs. `DEV_LOOPS_INSTALL_ENV` has no effect on declared validation commands.

Consumer note: in a consumer repository, run package-manager commands from the worktree root with the worktree's own binary, for example `./bin/yarn` or `corepack yarn`. Check that PATH does not put the main checkout's `bin/`, or another checkout's binaries, ahead of the worktree's. A command found there writes to that checkout instead of the worktree. Pin the package-manager version, for example with the `packageManager` field in `package.json` and corepack enabled. Without a pin, a system binary of another version can rewrite the lockfile.

## Coordination and collision checks

<!-- rule: WORKTREE-DEDUPE -->
`WORKTREE-DEDUPE`: Before creating a worktree, an agent MUST check `git worktree
list` for an existing entry at the target branch/path, and SHOULD reuse a
matching existing worktree instead of creating a second path for the same
branch when practical.

- Avoid branch-name and filesystem-path collisions by checking both branch intent
  and target path before `git worktree add`.
- When multiple agents or operators may touch the same issue, record which branch
  and worktree path are already in use before starting new mutation work.

## Cleanup and prune flow

A merge through `merge-pr.mjs` removes the merged branch's worktree. After a
merge that reports a cleanup skip, or when the work is abandoned, run
`cleanup-worktree.mjs` promptly ([Post-merge cleanup](#post-merge-cleanup),
`WORKTREE-CLEANUP`). That command deletes no branch, so after a skipped merge
cleanup, once it removes the worktree, run
`git update-ref -d refs/heads/<branch> <merged-head-sha>` from the main checkout.

## Never `git stash` in a shared-`.git` layout

<!-- rule: WORKTREE-NO-STASH -->
`WORKTREE-NO-STASH`: Agents MUST NOT run `git stash` (or `git stash pop`/`apply`) in this repo.
`refs/stash` is a single ref shared by every worktree over this repo's one `.git` directory, so a
stash pushed from one worktree can pop into a different worktree. Inspect working-tree changes with `git diff` (or
`git diff --staged`) instead; save them to a patch file (`git diff > patch.diff`, later `git apply
patch.diff`) if they need to survive a checkout, or use a separate scratch worktree/checkout
rather than stashing. The Claude Code PreToolUse Bash gate blocks `git stash` outright on this
repo — including behind an env-assignment, a `command`/`env`/`exec` wrapper, a path to the `git`
binary, or leading git global options (`-C`, `-c`, `--git-dir=`, `--work-tree=`) between `git` and
`stash`. The read-only `git stash list` and `git stash show` are allowed.

<!-- rule: WORKTREE-SUBAGENT-PUSH-GUARD -->
`WORKTREE-SUBAGENT-PUSH-GUARD`: A subagent MUST NOT run a `git push` with `--force*`, a single-dash option word that contains `f` or `d`, `--delete`, `--no-verify` (either as any unique git prefix, such as `--dele` or `--no-veri`), a `git -c core.hooksPath=<dir>` override, a `+` or `:` refspec or a `DEVLOOPS_ALLOW_MAIN=` assignment; the orchestrator runs only the forms that `MAIN-AGENT-ORCHESTRATOR-PUSH` names. The PreToolUse Bash gate denies them for a subagent on this repo and reads shell words, so quoted text and terminated heredoc bodies never match. The guard does not see `bash -c`, `eval`, aliases, a variable-assembled command, an `export DEVLOOPS_ALLOW_MAIN=1` in an earlier segment, a wrapper with options (`env -u X`, `nice -n 5`), `git --git-dir <path>` with a space, `git --config-env=core.hooksPath=VAR push`, a leading redirection before `git` (`>/tmp/push.log git push --force origin b`), the `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>` env forms that set `core.hooksPath`, a `git config core.hooksPath` run in an earlier segment or call, or a `$(git push ...)` inside an unquoted heredoc body. The deny reads the managed repo of the session cwd, not a `git -C` target.

## Stale base remedy

<!-- rule: WORKTREE-STALE-BASE-REMEDY -->
`WORKTREE-STALE-BASE-REMEDY`: When `origin/<base>` has commits the PR branch lacks, the remedy is
merge and re-check. Never rebase a pushed branch and never force-push it: merge `origin/<base>`,
push the merge and re-check at the new head. The merge procedure is owned by `GATE-EXEC-BASE-REFRESH` in
[Gate coordinator rules](gate-coordinator-contract.md#base-refresh-before-a-gate-round).
Run `dev-loops-run --repo-root <worktree> scripts/loop/pre-write-remote-freshness-guard.mjs --base <base>`
before a `pre_approval_gate` validation and before a `pre_approval_gate` dispatch. A `draft_gate` round needs no base merge. The guard script exits nonzero with
`base_stale_integrate_first`, the newer commits and any `foreignFiles` (files that differ from
`origin/<base>` only because the base moved), with `base_fetch_failed` when the fetch fails or times
out, or with `base_not_origin_branch` for a SHA, revision expression or non-origin remote ref.
Every `write-gate-context.mjs` run, with or without `--base`, checks the reviewed PR head against `origin/<PR base>`. A `pre_approval_gate` run refuses with `base_stale_integrate_first`, `base_fetch_failed` or `base_head_unresolved`, writing no artifact. A `draft_gate` run refuses with `base_fetch_failed` or `base_head_unresolved` and records `base_stale_integrate_first` in `baseFreshness` and continues. A `review` run records any non-current status in `baseFreshness` and continues. An unreadable PR base (`base_unresolved`) refuses on every gate.

## Lanes on a base branch other than the default branch

`<M>` is the main checkout and `<W>` the issue worktree. The commands use the base `integration/v2`.

The issue names its base with one body line ``Base branch: `integration/v2` ``. Text after the closing backtick is allowed. The value may also read `origin/<branch>`; startup removes the prefix. `loop startup --issue <n>` then prints `ensure-worktree` with `--base origin/integration/v2`; the line wins over `workflow.baseBranch`. Every line that starts with `Base branch:` counts, except inside a fenced code block. Two such lines, a value without backticks, or a name outside `[A-Za-z0-9._/-]` (or with a leading `-` or `/`, or `..`) stop startup with `base_branch_line_invalid`.

```sh
dev-loops-run --repo-root <M> cli/index.mjs loop startup --issue <n>
dev-loops-run --repo-root <M> cli/index.mjs loop ensure-worktree --repo-root <M> --issue <n> --base origin/integration/v2
dev-loops-run --repo-root <W> cli/index.mjs loop startup --issue <n> --claim
dev-loops-run --repo-root <W> cli/index.mjs loop pre-pr-review --scan --base origin/integration/v2 --body-file <body.md> --issue <n>
dev-loops-run --repo-root <W> cli/index.mjs pr create --repo <owner/name> --base integration/v2 --head issue-<n> --issue <n> --title "<title>" --body-file <body.md>
dev-loops-run --repo-root <W> cli/index.mjs loop startup --pr <pr> --claim
```

- The PR body names the issue with one line `Refs #<n> [slice: <id>]` and has no closing keyword. The issue matrix needs a `Slice` column that holds the id, also with one slice, else the checklist step refuses with `SLICE_UNRESOLVED`.
- The developer alone runs the `pre-pr-review` scan. The record run (with `--verdict`) takes the same `--base` as the scan.
- Gates, base refresh and merge use the same commands as for the default branch, because they read the base from the PR. The exception is `scripts/github/resolve-angle-carry-forward.mjs`: it reads `workflow.baseBranch` from the `.devloops` of the PR head, or uses the default branch without that setting. Before the first lane starts, the `.devloops` of the base branch must set `workflow.baseBranch` to that branch (here `integration/v2`).
- Run the first startup of an issue from the main checkout. A checkout with `workflow.baseBranch` prints that base also for an issue that belongs on the default branch.
- Restart a lane that has an open PR with `loop startup --pr <pr> --claim`. `loop startup --issue <n>` does not find a `Refs` PR.

After the merge, check that the PR is merged into `integration/v2`. Then close the issue; the next startup or `queue reconcile` moves its card to Done:

```sh
dev-loops-run --repo-root <M> cli/index.mjs issue edit --repo <owner/name> --issue <n> --state closed --reason completed
```

### Synchronization from the default branch

Synchronize when a slice needs a change from `main`, and otherwise once per day in the morning.

```sh
dev-loops-run --repo-root <M> cli/index.mjs loop ensure-worktree --repo-root <M> --slug <name> --base origin/integration/v2
dev-loops-run --repo-root <W> scripts/loop/resolve-pr-conflicts.mjs --base main --json
dev-loops-run --repo-root <W> cli/index.mjs pr create --repo <owner/name> --base integration/v2 --head <name> --issue <issue> --title "<title>" --body-file <body.md>
```

- The PR needs an issue whose matrix has a row for its slice id. Use one standing synchronization issue with rows for the slice id `sync`.
- The developer runs the `pre-pr-review` scan. The scan and its record run (with `--verdict`) take the same `--base origin/integration/v2`.
- An issue-less PR is no alternative: `loop startup --lightweight` refuses a change above the light-mode limits.
- Merge with `--method merge`. The default squash drops the ancestry, and the next synchronization then repeats the same conflicts.
- The size budget and the reviewers get the diff `origin/integration/v2...HEAD`. It holds every `main` change since the last synchronization.

## Fallback when worktrees are unavailable

<!-- rule: WORKTREE-FALLBACK -->
`WORKTREE-FALLBACK`: If `git worktree` is unavailable or the local environment
cannot create a worktree, the agent MUST say so explicitly and MUST use a
dedicated branch in the current checkout instead of failing closed — an
exception path that MUST NOT become the normal default for mutating local work.

## Non-goals

- No Windows symlink support (a `mode: link` entry assumes POSIX).
- No default provisioning file list — provisioning is opt-in per repo.
- Not a `node_modules` mirroring mechanism — deps belong to a frozen install in the worktree.
- No expansion of this guidance into a second backlog or planning system.
