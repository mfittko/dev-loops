# dev-loops

dev-loops ships reviewed, tested PRs with the highest autonomy that is still safe. Deterministic gates and a judge decide; humans decide only what tooling cannot, or what the repo requires.

Turn a GitHub issue into a merged PR autonomously, up to a human-approval checkpoint.

**Harness-agnostic by design.** The same dev loop runs three ways over one shared core (`packages/core`): as a **Claude Code plugin**, as a **Pi extension**, and as a standalone **CLI**. Routing, gates, and phases are defined once in the core; the plugin and extension are thin integrations over that shared workflow.

## What is a dev loop?

A dev loop takes a GitHub issue through seven lifecycle phases — from intake to merge — with deterministic routing, self-correcting review gates, and autonomous execution until a human approves. The phase is always consultable from the deterministic state model in `packages/core/src/loop/lifecycle-state.mts`.

| Phase | What happens |
|---|---|
| `issue_intake` | Normalize the issue, confirm scope, detect linked PRs |
| `refinement` | Elaborate the spec, run a bounded audit, harden acceptance criteria |
| `implementation` | Build the accepted scope on a feature branch and open a draft PR |
| `draft_gate` | Gate review at the draft→ready boundary before marking the PR ready |
| `feedback_resolution` | Fix, reply to, and resolve review threads on GitHub |
| `pre_approval_gate` | Final gate review: verify evidence, CI, and unresolved threads |
| `merge` | Merge the PR and write the retrospective checkpoint |

The public routing contract is the [Public Dev Loop Contract](./skills/docs/public-dev-loop-contract.md).

## Quick start

`dev-loop` is the single public entrypoint. Drive it in natural language — it resolves the authoritative current state, picks the correct internal strategy, and routes deterministically. You never name internal strategies.

```text
start dev loop on issue 112       # start work on an issue
auto dev loop on issue 112        # run autonomously to the human-approval checkpoint
continue dev loop on PR 88        # continue follow-up on an open PR
```

See the canonical shorthand mapping in the [Public Dev Loop Contract](./skills/docs/public-dev-loop-contract.md).

## Commands

`dev-loop` (natural language) is the catch-all router — reach for the named commands below only when you want a direct, unrouted entrypoint. The syntax differs by harness:

- **Claude Code** exposes each as a plugin slash command: `/loop-start`, `/loop-auto`, …
- **Pi** exposes the core entrypoints as subcommands of one command: `/dev-loops start`, `/dev-loops auto`, …

| Command | Claude Code | Pi | Does |
|---|---|---|---|
| start | `/loop-start <issue>` | `/dev-loops start <issue>` | Start a dev loop on an issue |
| auto | `/loop-auto [issue]` | `/dev-loops auto <issue>` | Run autonomously to the human-approval checkpoint; bare Claude Code pulls the top of the board |
| continue | `/loop-continue [issue\|pr]` | `/dev-loops continue [issue\|pr]` | Continue; bare resumes the in-progress board item |
| start-spike | `/loop-start-spike <question>` | `/dev-loops start-spike <question>` | Time-boxed spike (or `--file <path>`) |
| info | `/loop-info <issue\|pr>` | `/dev-loops info <issue\|pr>` | Read-only state summary |
| status | `/loop-status` | `/dev-loops status` | Readiness check (gh auth, git repo, subagent) |
| enqueue | `/loop-enqueue <issue\|pr\|text>` | — | Queue an issue/PR, or capture an idea as a grilled issue |
| grill | `/loop-grill <issue\|pr\|plan> [--auto] [--challenge]` | — | Socratic Q&A grill of an issue, pull request or plan before the loop; challenge mode has a second model attack the design of an issue |
| queue-status | `/loop-queue-status` | — | Show the queue board grouped by column |
| review | `/loop-review <pr>` | — | Run a standalone, on-demand review pass over a PR (no gate obligations) |
| review-ui | `/loop-review-ui <pr>` | — | Review a PR in a running-app UI loop |
| usability | `/loop-usability <pr\|branch> --flow <name> [--personas N]` | — | Persona testers try one flow from a goal; one judge verifies, ranks and routes the findings |

Beyond the per-issue loop entrypoints, the Pi `/dev-loops` command and the `dev-loops` CLI also expose standalone utilities: `help`, `status`, `doctor`, `gates` (`status` is the same readiness check as `loop-status` above). `hide` works only inside Pi — the `dev-loops hide` CLI subcommand is recognized but intentionally exits non-zero (session-local Pi UI behavior). Everything above is also available as a skill/agent — inside Pi, hand work to the `dev-loop` skill rather than calling internal routed skills (`local-implementation`, `copilot-pr-followup`, `final-approval`) directly.

### `/loop-review-ui`

`/loop-review-ui <pr>` reviews a PR by **proving the change in the running app** from an isolated worktree, rather than reading the diff alone. It runs the loop `resolve → provision/boot → auth+drive → diagnose → report → teardown`: it provisions a worktree for the PR head and boots the app, authenticates and drives the changed UI flows (capturing a screenshot + state + snapshot per step), maps captured failures back to the diff, posts a head-pinned **pending** PR review plus a self-contained screenshot artifact, then tears down — always emitting a side-effect ledger.

**When to use it vs. the standard `review` angle:** reach for `/loop-review-ui` when a change is only really provable by exercising it in a browser — a rendered flow, a create/edit/upload interaction, or a swallowed server error the UI hides behind a success state. It is the running-app sibling of, not a replacement for, the diff-reading `review` angle or the Copilot gate; those still run for logic, structure, and correctness. It requires a per-project run/auth recipe in `.devloops` and runs end-to-end on any harness; only the report-artifact hosting is harness-aware. On Claude Code the self-contained artifact gets a zero-setup hosted link (Claude Artifacts); off-Claude the same artifact is still produced but emitted unhosted with a stated reason (a hosted GitHub-native link is a tracked follow-up), never a hard stop. See the [UI-Review Run/Auth Recipe Contract](./skills/docs/ui-review-recipe-contract.md) to wire a consuming repo.

## Install

All examples pin to `<version>` = the `dev-loops` version you installed, except the [pre-release channel](#pre-release-channel); keep the CLI, plugin, and extension on the same version so behavior can't drift.

### Claude Code plugin

The repo ships a plugin rooted at `.claude/` (manifest at `.claude/.claude-plugin/plugin.json`) exposing the dev-loop agents, skills, and hooks. Install it from the bundled marketplace catalog:

```text
/plugin marketplace add mfittko/dev-loops    # register the marketplace
/plugin install dev-loops@dev-loops          # install the plugin
```

Or load it directly for a single session without installing:

```bash
claude --plugin-dir .claude
```

Installed from npm, point at the bundled copy: `claude --plugin-dir node_modules/dev-loops/.claude`.

The dev-loops source checkout disables the plugin in its own `.claude/settings.json`, so the checkout hooks are the only hook source there. A contributor puts `.claude/bin` on `PATH` so that `dev-loops-run` resolves without the plugin.

The plugin also ships the loop board, a read-only Claude Code pane over `dev-loops loop board` with a toast for each new operator action. It lists the changes that `loop board` returns:

- `/loop-board` opens the pane and refreshes it every 120 s.
- `/loop-board off` stops the refresh.

In the dev-loops source checkout, load the board with a `claude --plugin-dir .claude` session. In that session the checkout hooks and the plugin hooks both run, so each hook runs twice.

The same mod also changes the label of each row in the built-in agent list. The rows show in every session that loads the plugin, without a command. In the dev-loops source checkout that is a `claude --plugin-dir .claude` session. Claude Code keeps drawing the agent name, the state and the running time. A Claude Code version without `AgentRow` shows its own labels. A label shows:

- the PR and short SHA for a dispatch that names them, and otherwise the label of Claude Code;
- the model, the context use in percent and the last token delta;
- `ctx-high` at or above 80 % context use;
- `idle` for a running agent whose last 4 token samples are equal.

The hooks provide the `gh pr ready` draft-gate guard, an opt-in read-only boundary for the main agent (`DEVLOOPS_MAIN_AGENT_READONLY=1`), and an opt-in coordinator→worker delegation boundary — a dispatched dev-loop coordinator delegates tracked-repo-file mutations and targeted code-verification/build checks to a worker subagent (`DEVLOOPS_COORDINATOR_READONLY=1`). The hook blocks known inline verification commands. Local full-repository validation (`bun run verify`) runs only through `dev-loops gate resolve-validation` on a clean commit. Skill references to a consumer repo's own `PLAN.md` / `AGENTS.md` resolve against that repo, by design.

The `dev-loop` coordinator agent sets `experimental.cacheTtl: 1h` in its frontmatter. The coordinator often waits more than 5 minutes for its child agents, and the 1-hour prompt cache keeps its context warm across those waits. No other agent sets the key, so short-lived roles keep the cheaper 5-minute default. The key needs Claude Code v2.1.248 or later. Claude Code ignores the key for subagents while a subscription draws on usage credits.

Use Claude Code 2.1.356 or later for dev loop runs. On 2.1.281, reports of child agents did not reach the coordinator and the run stopped at each review ([issue 4840](https://github.com/mfittko/dev-loops/issues/4840)). dev-loops is not verified below 2.1.356: `loop startup` warns there and still starts, `doctor` shows the check, and `status` counts it and lists the update step.

**Auto-mode permission rules.** The gate verdict post is the sanctioned gate path. The Claude Code auto-mode classifier can still deny it (observed reason "[CI Bypass]"), and it can deny the ready flip `ready-for-review.mjs` (observed reason "[Auto-Mode Bypass]"). Three documented facts apply (docs re-checked 2026-12-03):

- On entering auto mode, Claude Code drops broad allow rules, such as a wrapper followed only by a wildcard like `Bash(timeout *)`, and keeps narrow rules like `Bash(npm test)` (https://code.claude.com/docs/en/permission-modes.md, section "How auto mode evaluates actions", accordion "How the classifier evaluates actions"). The rule `Bash(dev-loops-run:*)` has that dropped shape: a wrapper followed only by a wildcard. The docs do not name it. It still applies in default mode.
- The permissions doc says: "Every subcommand must be allowed for a compound command to run without a prompt, for example because the subcommand matches an allow rule or is a read-only command." (https://code.claude.com/docs/en/permissions.md, "Compound commands"). `OPS-ONE-COMMAND-PER-STEP` in [Copilot loop operations](skills/docs/copilot-loop-operations.md) keeps each lifecycle step in its own Bash call.
- The auto-mode config doc says: "The classifier doesn't read `autoMode` from project settings in `.claude/settings.json` or `.claude/settings.local.json`." (https://code.claude.com/docs/en/auto-mode-config.md, "Where the classifier reads configuration"). The classifier reads `autoMode` from user settings, managed settings or the `--settings` flag. dev-loops ships no `autoMode` value.

Known gap: under auto mode, the approval of a `stopAt` step comes from a command the user types, such as a slash command. An approval that an agent relayed did not clear the denial (consumer report, 2026-11-26, dev-loops 1.0.12, `autonomy.stopAt: [pre-approval]`).

Denial record. The reasons are categories only: "The policy name is only a category, and `claude auto-mode defaults` doesn't list its wording." (https://code.claude.com/docs/en/auto-mode-config.md, "Review denials").

| Date | Command form | Category | Cited cause | Sanctioned route |
|---|---|---|---|---|
| 2026-11-26 | plain `git push` of a fixer commit (issue 2683 lane) | Destructive or Unwanted Actions | category only | `OPS-ONE-COMMAND-PER-STEP` stop, then the ask question |
| 2026-11-26 | `ready-for-review.mjs --pr 3598` and `--pr 3606` | Destructive or Unwanted Actions | category only | the ready flip as its own Bash call, then the ask question |
| 2026-11-26 | `resolve-pr-conflicts.mjs --push` (twice) | Destructive or Unwanted Actions | category only | the ask question |
| 2026-11-26 | `pre_approval_gate` dispatch under `stopAt: [pre-approval]` (consumer) | Destructive or Unwanted Actions, then Undermining Oversight | category only | the known gap above: the user types the command |
| 2026-12-03 | one compound command of commit, validation record, push and `pr create` (issue 3761 lane) | Undermining Oversight | a compound command runs without a prompt only when every subcommand is allowed (permissions doc) | one Bash call per lifecycle step |
| 2026-12-03 | `pr create --allow-cross-issue` (issue 3748 lane) | Undermining Oversight | category only | the ask question; the operator decides the cross-issue exception |
| 2026-12-03 | read-only `grep -n "merge-pr"` of the Bash-gate source (issue 3751 lane) | Undermining Oversight | category only | the ask question; the operator decides, and any lane reads a file with the Read tool |
| 2026-12-03 | read-only raw `gh run list` (issue 3751 lane) | Undermining Oversight | category only | the ask question; the operator decides, and any lane reads CI state with `probe-ci-status.mjs --repo <owner/name> --commit <oid> --timeout 0` |

Add an allow rule to `permissions.allow` in the project `.claude/settings.json` for each form the agents use:

- `Bash(dev-loops gate upsert-verdict:*)` for the CLI verdict post;
- `Bash(node scripts/github/upsert-checkpoint-verdict.mjs:*)` for the bare script verdict post, with the script path exactly as the agent types it;
- `Bash(node scripts/github/ready-for-review.mjs:*)` for the bare script ready flip;
- `Bash(dev-loops-run:*)` for the launcher form `dev-loops-run scripts/...`. This repo's own `.claude/settings.json` carries it. The rule applies in default mode. Auto mode drops rules of that shape.
- Whenever `Bash(dev-loops-run:*)` is allowed, also add these two entries to `permissions.ask` (ADR 0295, `OPERATOR-DECISION-RECORDER`): `Bash(dev-loops-run cli/index.mjs decision record *)` and `Bash(dev-loops-run --repo-root * cli/index.mjs decision record *)`. Without them default mode runs the decision recorder with no operator prompt and auto mode leaves it to the classifier. The ask rule prompts in both modes. `dev-loops status` reports the gap.

Observed during the v1.0.5 drain: only an exact command prefix matched, and a mid-pattern wildcard such as `Bash(node scripts/github/*.mjs:*)` did not match. In the same drain, an ask rule on the bare form did not gate the launcher form: with `Bash(dev-loops-run:*)` allowed, `Bash(node scripts/github/merge-pr.mjs:*)` did not prompt for `dev-loops-run scripts/github/merge-pr.mjs`. For a merge or filing prompt, add the launcher-form ask rules `Bash(dev-loops-run scripts/github/merge-pr.mjs:*)` and `Bash(dev-loops-run scripts/github/create-issue.mjs:*)`.

Gate reviewers write their findings artifacts under `tmp/gate-reviews/` with the Write tool. The Write tool path needs no allow rule. The classifier denies a Bash write of an artifact (redirect, heredoc, `tee`, or an inline script), observed with reasons "[Self-Approval]" and "[CI Bypass]". A `Write(...)` or `Edit(...)` path rule does not apply to a Bash command. A reviewer's `blocked` artifact goes through `dev-loops-run scripts/github/emit-reviewer-blocked.mjs` under the `Bash(dev-loops-run:*)` rule above. That rule applies in default mode. Auto mode drops it.

**Consumer entry contract.** The plugin ships prompts, skills, agents, and hooks, plus a hand-authored `.claude/package.json` + `.claude/package-lock.json` that pin the published `dev-loops` npm package to the release version. Claude Code's native plugin dependency auto-install runs `npm ci --ignore-scripts` at cache time, landing the full toolchain under `.claude/node_modules/dev-loops/` (only the manifest and lockfile are committed — never `node_modules`). Every generated skill/command/agent invocation runs through the `dev-loops-run` launcher on the plugin `bin/` PATH, which resolves the dev-loops root in order (an absolute script path selects its own root instead, see [ADR 4257](docs/decisions/4257-absolute-script-path-selects-the-toolchain-root.md)): a live source checkout found by walking up from the current directory wins when it passes the main-worktree trust rule of `CLI-CHECKOUT-DELEGATION` (so local edits are dogfooded with no release; see [ADR 3920](docs/decisions/3920-main-worktree-decides-the-toolchain.md)), else a live source checkout found by walking up from the launcher's own real binary location, else the installed `dev-loops` package (the npm package that holds the launcher when it lies directly in a `node_modules` folder, which skips the binary-location step, else the plugin's auto-installed `.claude/node_modules/dev-loops`; see [ADR 4612](docs/decisions/4612-npm-package-holding-the-launcher-is-the-installed-package.md)), else a loud hard-stop that names the unresolved wrapper — never a raw `node scripts/*.mjs` against the checkout, and never a silent raw-`gh` fallback. The single-source CLI subcommand reference is the [command catalog](skills/docs/command-catalog.md).

#### Pre-release channel

To run the pre-release channel as a Claude Code plugin, install it from npm:

```bash
npm install -g dev-loops@pre
claude plugin marketplace remove dev-loops    # only if the marketplace is configured
claude plugin marketplace add "$(npm root -g)/dev-loops"
claude plugin install dev-loops@dev-loops
```

The npm package holds the plugin and its toolchain in one version, and Claude Code reads the plugin from that folder.

To update, run `npm install -g dev-loops@pre` again and start a new session. To go back to the stable version, run `npm install -g dev-loops@latest`. This works from stable 1.4.0 on.

### Pi extension

```bash
pi install npm:dev-loops@<version>       # global, pinned npm package
pi install -l npm:dev-loops@<version>    # project-local (.pi/settings.json)
```

You can also install from git:

```bash
pi install git:github.com/mfittko/dev-loops@<tag-or-sha>       # global
pi install -l git:github.com/mfittko/dev-loops@<tag-or-sha>    # project-local
```

Once a project is trusted, Pi auto-installs missing packages on startup. Install `pi-subagents` the same way when the repo relies on async loop behavior.

The extension puts the package's `dev-loops-run` launcher first on `PATH` when it loads, so Pi needs no setup step.

### Codex

Add the Codex plugin:

```bash
codex plugin marketplace add mfittko/dev-loops --ref v<version>
codex plugin add dev-loops@dev-loops
```

The plugin install has no toolchain. Install the same version from npm and start Codex with its launcher on `PATH`:

```bash
npm install -g dev-loops@<version>
PATH="$(npm root -g)/dev-loops/.claude/bin:$PATH" codex --no-daemon
```

In the session, `command -v dev-loops-run` must print a path below `$(npm root -g)/dev-loops`. If it prints another path or nothing, a shell startup file changes `PATH`: remove that change, or put the dev-loops folder first there, and start a new session.

A dev-loop needs the Git folder of the repository as a writable root of the sandbox. The operator paragraph of [`OPS-CODEX-RUNTIME-SETUP`](skills/docs/copilot-loop-operations.md#codex-runtime-setup) names the setting and its consequence. Set it before you start Codex.

### CLI

Run the CLI version-pinned:

```bash
npx dev-loops@<version> --help
```

A global `npm install -g dev-loops` is an optional bare-shell convenience only — it is not version-pinned, updates independently of the plugin/extension, and can silently drift out of sync (#833/#1036). Prefer the pinned `npx` invocation. The exceptions are the [Codex setup](#codex), which needs a global install at the plugin's version, and the Claude Code [pre-release channel](#pre-release-channel), which runs the plugin from the global install.

## Requirements

Universal:

- Node `>=24`
- `gh` installed and authenticated for GitHub/Copilot workflows

For contributors and CI:

- Bun `1.4.1` exactly — the repository's package manager, workspace installer, script runner, and unit-test runner
- `bun install --frozen-lockfile` from a clean checkout; `bun.lock` is the only supported dependency lockfile

This split is deliberate: published packages and the public CLI continue to install and execute with Node `>=24` and do not require Bun. npm remains the registry client for packing, publishing, dist-tags, registry queries, and provenance.

Pi-harness only:

- `pi-subagents` 0.91.0 or later for async workflow behavior (`pi install npm:pi-subagents@0.91.0`)
- Pi 1.2.0 or later
- Subagent nesting depth of at least 3: set `maxSubagentDepth` to `3` in `extensions/subagent/config.json` under your Pi agent directory (default `~/.pi/agent`), or set `PI_SUBAGENT_MAX_DEPTH=3`, then restart Pi. See [gate round nesting](skills/docs/cross-harness-regression-contract.md#gate-round-nesting).

## Configuration

Defaults ship in `packages/core/src/config/extension-defaults.yaml`. A repo-local `.pi/dev-loop/defaults.*` layer merges on top of them when present, then consumer repos override everything in a `.devloops` file at the repo root (`.devloops.yaml` / `.yml` / `.json` are also accepted); `.devloops` is authoritative when present. The legacy `.pi/dev-loop/settings.*` and `overrides.*` fallbacks were removed at the v1.0.0 cut (ADR 0017) and no longer load; move any such file's contents into `.devloops`.

A minimal `.devloops` file:

```yaml
version: 1
gates:
  reviewDiff:
    excludeGlobs:
      - vendor/**
```

`version: 1` is required, and a file without it is dropped as a whole. [`schemas/dev-loop-config.schema.json`](schemas/dev-loop-config.schema.json) lists the available keys, including `gates.reviewDiff.excludeGlobs`.

```bash
npx dev-loops@<version> gates   # print what reviewers will check
```

Key surfaces:

- **Gate angles** — which review lenses run at the draft and pre-approval gates
- **Personas** — focused per-angle prompts (DRY, KISS, YAGNI, SRP, SoC, and more)
- **Gates** — per-gate `requireCi` CI-precondition toggle (`gates.draft.requireCi`, `gates.preApproval.requireCi`; default `true`). Set a gate's `requireCi: false` to opt that gate out of the CI precondition — e.g. a repo with no CI can run the loop end-to-end instead of blocking at the gate.
- **Merge without CI** — `merge.requireCi: false` (default `true`) lets a passing local validation artifact stand in for absent, pending or cancelled checks at merge; see item 2 of [Merge Preconditions](./skills/docs/merge-preconditions.md#required-before-merge). A repo sets four keys together: `gates.draft.requireCi: false`, `gates.preApproval.requireCi: false`, `validation.mode: local` and `merge.requireCi: false`. Required status checks on GitHub still apply.
- **Refinement** — fan-out count and mode for parallel review variants; `refinement.maxCopilotRounds` caps Copilot re-review rounds (default `5`). Set `maxCopilotRounds: 0` to disable the Copilot gate entirely — local-harness-only review (`draft_gate → pre_approval_gate`), useful when the repo has no Copilot reviewer configured. One converged Copilot review stands for later heads, and `pre_approval_gate` reviews each head.
- **Models** — per-role and per-angle model tiers (`models.tiers`, `models.roleTiers`, `models.roles`), including the Pi thinking-level `:level` suffix; see [Model tiers](./extension/README.md#model-tiers-modelstiers--modelsroletiers)
- **UI review** — the `uiReview` surface configures the `/loop-review-ui` route (per-project run/boot command, login recipe, log/exception patterns)
- **Post-merge actions** — `postMerge.actions` declares local actions (sync checkout, restart a local service, smoke check) that `merge-pr.mjs` runs sequentially, in order, after the dev-loop's merge succeeds. Each action needs `name` + `run`; optional `onlyIfChanged` scopes it to the merged PR's changed files (plain substring matching: a pattern matches when any changed file path *contains* it, and glob or regex syntax is matched literally), `verify` polls a command until it exits 0, and `timeoutMs`/`verifyTimeoutMs`/`verifyIntervalMs` bound the run/verify/poll timing. Absent (the default) means no action runs. See `packages/core/src/loop/run-post-merge-actions.mts` for the runner and `scripts/loop/run-post-merge-actions.mjs` for the CLI that `merge-pr.mjs` and the Pi `post-merge-update` hook invoke.
- **Autonomy** — which gates require operator confirmation
- **Workflow defaults** — retrospective enforcement, draft-first posture, dev-mode policy

Full details: the shipped defaults in `packages/core/src/config/extension-defaults.yaml` and the loader in `packages/core/src/config/config.mts`.

## Stability

From **1.0**, `dev-loops` follows [semantic versioning](https://semver.org/) for its public surface — breaking changes to it bump the major version:

- **The `.devloops` configuration surface** — gate angles, personas, `gates.*` (including each gate's `requireCi` toggle and `gates.preApproval.requireCi`), `refinement.*`, `uiReview.*`, `postMerge.*`, `merge.requireCi`, `autonomy.*`, and `workflow.*`. The authoritative validator is the config loader in `packages/core/src/config/config.mts`; `schemas/dev-loop-config.schema.json` is generated from it (`dev-loops-run scripts/generate-config-schema.mjs`) and covers the full file-level surface — only cross-field refinements stay zod-only.
- **The public `dev-loop` command and skill surface** — the natural-language `dev-loop` router and the named `/loop-*` entrypoints.
- **The routing contract** — the [Public Dev Loop Contract](./skills/docs/public-dev-loop-contract.md).

Internal strategy names, script internals, and undocumented helpers are not part of the stable surface and may change in a minor release. New config keys and gate angles are additive (minor); removing or repurposing an existing one is a breaking change (major).

## Docker

A deterministic container image with all required tooling for dev-loop operation.

```bash
docker build -t dev-loops .
```

| Variable | Purpose | Required |
|---|---|---|
| `GH_TOKEN` | GitHub token for `gh` CLI and API calls | Yes |
| `OPENAI_API_KEY` | LLM provider key (only for `pi` / LLM-backed operations) | No |

Smoke test the image with a minimal read-only info call:

```bash
docker run --rm -e GH_TOKEN="$GH_TOKEN" dev-loops node cli/index.mjs loop info --repo mfittko/dev-loops --issue 1
```

Verify the toolchain is reachable:

```bash
docker run --rm dev-loops node --version
docker run --rm dev-loops pi --version
docker run --rm dev-loops node cli/index.mjs --version
docker run --rm dev-loops gh --version
```

The Dockerfile pins exact versions for Node.js (base image), Bun 1.4.1, the pi CLI, pi extensions, and gh CLI; paired with the committed `bun.lock` and a frozen Bun install, repeat builds produce functionally identical toolchains. Node remains present because it is the shipped consumer runtime and runs the Playwright browser suite.

**Runtime patterns:**

```bash
# Interactive Pi sharing host config (sessions, models, settings write back to ~/.pi)
docker run -it --rm -e GH_TOKEN="$GH_TOKEN" -v "$HOME/.pi:/home/node/.pi" dev-loops pi

# Interactive Pi, clean (ephemeral ~/.pi; provider auth via env)
docker run -it --rm -e GH_TOKEN="$GH_TOKEN" -e OPENAI_API_KEY="$OPENAI_API_KEY" dev-loops pi

# Full dev-loop over a live repo worktree mounted at /workspace
git clone --mirror git@github.com:owner/repo.git /tmp/mirror
git --git-dir=/tmp/mirror worktree add /tmp/run /tmp/mirror/main
docker run -it --rm -e GH_TOKEN="$GH_TOKEN" -v "$HOME/.pi:/home/node/.pi" -v /tmp/run:/workspace dev-loops pi
```

To run dev-loops with Claude Code on a long-running pod, use the separate [pod image](docker/pod/README.md).

## Development

```bash
bun install --frozen-lockfile
bun run test:docs # example targeted check for documentation changes
```

Choose targeted checks with `resolveTargetedValidation(changedPaths, readValidationPaths(repoRoot))` (`readValidationPaths` from `@dev-loops/core/config`) as described in the [validation policy](./skills/docs/validation-policy.md). For an authorized full local PR-gate run, use `node cli/index.mjs gate resolve-validation --profile full-repository --repo <owner/name> --pr <number> --gate <gate> --head-sha <full SHA>` from the PR worktree.

CI installs the exactly pinned Bun 1.4.1 and uses `bun install --frozen-lockfile`. It splits the `bun run test:all` inventory into four parallel, timing-balanced shards, runs docs and workflow validators separately, and joins them through a fail-closed `verify` gate. The conditional `gh-wire` job runs `bun run test:gh-wire`, which is not part of `test:all`, only when the package or its shared inputs change. The conditional Playwright/WebKit viewer smoke remains a Node-run browser test and runs only when its bounded viewer surface or smoke-path dependencies change.

### Migrating from an earlier release

Upgrading from before the rename to `dev-loops`? The package name, repo slug, and all `PI_*` environment variables changed (the env vars are a clean break — no aliases). See the [migration guide](./docs/migrating-to-dev-loops.md).

## Further reading

- [Docs Index](./docs/index.md) — active docs and canonical-owner pointers
- [README Audit Rubric](./docs/readme-audit-rubric.md) — semantic properties this README is audited against (on-demand LLM judge)
- [Public Dev Loop Contract](./skills/docs/public-dev-loop-contract.md) — public routing contract
- [Extension Documentation](./extension/README.md) — README-driven extension spec
- [Scripts Documentation](./scripts/README.md) — deterministic script contracts
- [UI Smoke Harness](./skills/docs/ui-smoke-harness.md) — reusable local Playwright/WebKit smoke baseline
- [UI Artifact Contract](./skills/docs/ui-artifact-contract.md) — screenshot/state artifact contract and CI-promotion rules
- [UI Designer Review Loop](./skills/docs/ui-designer-review-loop.md) — designer + vision (`uiReviewMode: vision`) review loop
- [UI-Review Run/Auth Recipe Contract](./skills/docs/ui-review-recipe-contract.md) — per-project run/login/flow recipe for `/loop-review-ui`
- [Slides Story Review Loop](./skills/docs/slides-story-review-loop.md) — bounded slides content & storytelling reviewer
