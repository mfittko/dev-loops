# Cross-Harness Regression Contract

Canonical owner for harness-agnostic non-regression across Pi and Claude Code.

## What counts as a harness-specific change

A change is harness-specific when it touches a seam that branches by runtime harness (Pi vs Claude Code), including:

- Runner coordination (`scripts/loop/pr-runner-coordination.mjs`, `scripts/loop/_pr-runner-coordination.mjs`)
- Run-id injection / async-start semantics (`packages/core/src/loop/async-start-contract.mjs`, `packages/core/src/loop/run-context.mjs`)
- Subagent / Task fan-out tool provisioning
- Harness-specific environment variables (`PI_SUBAGENT_RUN_ID`, `DEVLOOPS_RUN_ID`)
- Session/intercom wiring
- TUI behavior
- Any capability detection or `process.env` branch whose outcome differs per harness

## Required cross-harness test coverage

Every harness-specific change MUST add or keep a test that exercises the path of the harness it does not directly target. A pull request that alters behavior on one harness without any test evidence for the other harness fails this contract.

## The additive/no-op bar

State the bar symmetrically, in both directions:

- A change additive on Pi MUST be a no-op on Claude Code, or its effect on Claude Code MUST be explicitly validated by a test.
- A change additive on Claude Code MUST be a no-op on Pi, or its effect on Pi MUST be explicitly validated by a test.

Definitions:

- **No-op**: the existing test suite for the other harness passes unmodified — no assertion needed to change, no new test required, because the seam does not fire for that harness.
- **Explicitly validated**: a new or updated test directly asserts the other harness's resulting behavior (not merely "did not throw"), covering both the case where the seam is inert and the case where it participates.

## Pi-only prose in shared docs

<!-- rule: CROSS-HARNESS-PI-ONLY-MIRROR -->
`CROSS-HARNESS-PI-ONLY-MIRROR`: In a shared doc with a `.claude/` mirror, authors MUST wrap prose that applies only to the Pi runtime between &lt;!-- pi-only --&gt; and &lt;!-- /pi-only --&gt;. Keep shared comparisons and Claude-specific guidance outside those blocks.

## Claude-Code-path test inventory

When a change targets a Claude-Code-specific seam, the following suites are the baseline that MUST stay green, and are the first place to add coverage for a Pi-originated change that MUST NOT regress Claude Code:

- `bun run test:assets` — runs `test/contracts/*.test.mjs`, including `test/contracts/claude-assets-reproducible.test.mjs`, `test/contracts/claude-headless-smoke.test.mjs`, `test/contracts/claude-plugin-manifest.test.mjs`, `test/contracts/claude-plugin-marketplace.test.mjs`, `test/contracts/claude-hooks-settings.test.mjs`, and `test/contracts/cli-harness-agnostic.test.mjs`
- `bun run smoke:headless` — runs `scripts/claude/headless-info-smoke.mjs` on the supported Node runtime; this is a manual/local-only check, not part of `bun test` or `bun run verify` and not run by CI — run it directly when a change touches Claude Code headless-info behavior
- `bun run test:core` — runs `packages/core/test/*.test.mjs`, including `packages/core/test/claude-headless-entry.test.mjs`, `packages/core/test/claude-hook-decisions.test.mjs`, `packages/core/test/run-context.test.mjs`, `packages/core/test/async-start-contract.test.mjs`

Symmetrically, for a change targeting the Claude-Code-specific seam that MUST NOT regress Pi, `bun run test:extension` (which runs `test/extension-*.test.mjs`, including `test/extension-pi-adapter.test.mjs`, the Pi-side adapter inventory) is the baseline suite to check and extend.

## How to add coverage

1. Identify the harness-specific seam the change touches (see the surface list above).
2. Locate the existing test file that already covers that seam for the harness being changed, and its counterpart for the other harness (from the inventory above, or the nearest analogous file).
3. Add or extend a test asserting the other harness's behavior directly — do not rely on an untested assumption that the change is inert there.
4. Run the relevant suite locally (`bun run test:assets`, `bun run test:core`, `bun run test:extension`, or `bun run smoke:headless` as applicable) before opening the pull request.

## Gate round nesting

Every harness MUST provide subagent nesting depth 3 for the round shape defined by
[`GATE-EXEC-GATE-COORDINATOR`](gate-coordinator-contract.md#round-owner-the-gate-coordinator).

<!-- pi-only -->
On Pi, the `tool_call` hook checks fresh top-level `dev-loop` launches via `subagent` and
workflow `subagent_launch` calls, leaving resumes (`subagent_resume` or a `resume` field) alone. It mirrors pi-subagents'
`resolveCurrentMaxSubagentDepth`: `PI_SUBAGENT_MAX_DEPTH` (blank or whitespace
means 0), then `maxSubagentDepth` in `extensions/subagent/config.json` under
`PI_CODING_AGENT_DIR` (default `~/.pi/agent`) if the installed pi-subagents loader accepts the
config, then 2. If the loader is unavailable or rejects the config, the file cannot raise the
ceiling. Below 3, set `PI_SUBAGENT_MAX_DEPTH=3` or unset the override, correct any invalid settings
and set `maxSubagentDepth` to 3 in that file, then restart Pi. The hook reads the live file, but
pi-subagents loads it at registration: without a restart, the hook can pass while the round still
fails closed at fan-out.
<!-- /pi-only -->

## Comment trust predicate

`GATE-REVIEW-COMMENT-TRUST` (ADR 0238, owner: [Gate fixer contract](./gate-fixer-contract.md#comment-trust)) is enforced in shared scripts and the core module, so Pi and Claude Code take the same path. The cross-harness row is `test/contracts/comment-trust-rule-contract.test.mjs` plus the trust cases in `test/loop/emit-fixer-work-order.test.mjs`; neither depends on a harness identity.

## Read-only role enforcement on Pi

The judge boundary is enforced on both harnesses. The reviewer boundary is enforced on Pi only. Claude Code enforces the judge boundary in the PreToolUse Bash gate (`decideBashGate`), which gates the judge (see [Main-agent contract](./main-agent-contract.md)). Pi enforces the judge and reviewer boundaries in the `tool_call` handler in `extension/readonly-role-gate.ts`. The handler resolves the role on every call from the calling session's own `ctx.getSystemPrompt()`. The role marker is the `active_agent` tag with a `name` attribute that pi-subagents writes into each named child's system prompt. The marker value is the `name` frontmatter of `agents/*.agent.md`. dev-loops sets no env marker. The untagged row is additionally scoped to the calling session: the handler consults `ctx.getSessionId()` against the native-async marker pair, so a lone `PI_SUBAGENT_CHILD=1`, a blank `PI_SUBAGENT_PARENT_SESSION`, an absent or blank calling session id, or a calling session whose own id equals the recorded parent marker stays the unrestricted main agent. Resolution is fail closed:

| Input | Resolved behavior |
|---|---|
| No tag, not a native async child session | Main agent, unrestricted |
| No tag, native async child session (`PI_SUBAGENT_CHILD=1` plus a non-blank `PI_SUBAGENT_PARENT_SESSION`, and a non-blank calling session id that differs from the parent marker) | Pull-only |
| One distinct name `judge` | Pull line plus the `check-judge-decision.mjs` line |
| One distinct name `review` | Pull line plus read and search forms |
| One distinct name, another roster role | Unrestricted |
| Blank name, an unknown `dev-loops:` name, or two different names | Pull-only |
| A bare name outside the roster (`reviewer`, `worker`, `scout`) | Unrestricted, as on Claude Code |

Use the native search tool or shell search form that the current role and harness permit. In Codex, follow the role's scoped search and read authority and the managed tool permissions. A marked policy denial permits a single role-authorized correction under [OPS-POLICY-HOOK-DENIAL-RECOVERABLE](copilot-loop-operations.md#hard-rule-policy-hook-denial-is-recoverable).

The judge may run only the sanctioned `pull-work-order.mjs` line (the plain line, or the root form `dev-loops-run --repo-root <root> scripts/github/pull-work-order.mjs <executionIdentity>` when `<root>` is a safe absolute path that holds the execution index entry; both harnesses call the core function `isRootPullLineWithIndexEntry`, ADR 3887), the two template forms of ADR 2482 (`--role <role> <executionIdentity>` and `--role <role>`, each plain or with the root prefix, through the shared core functions `isPlainTemplatePullLine` and `isRootPullLineWithIndexEntry`; `packages/core/test/hook-template-pull.test.mjs` pins the Pi template forms next to the Claude ones), the `check-judge-decision.mjs --file` line (a `tmp/gate-judge/` path, no `..`, no chaining) and, on Claude Code, read-only search commands (`grep`, `rg`, `git show`, `git diff`; ADR 0269, ADR 4533). The Pi judge reads and searches with the shell-free builtins `read`, `grep`, `find` and `ls`: `TOOL_NAME_MAP_PI` maps `search` to `grep`, `find` and `ls`. The reviewer may also run shell-inert read and search commands. Reviewer words are unquoted, fully single-quoted or fully double-quoted, and one trailing `| cut -c<N>-<M>` is allowed. Both roles are denied test and build commands. The `gate-coordinator` role is not restricted on Pi. Known limitation: the bash gate does not bound the reviewer's own `write` and `edit` tools, which can author a script that an allowed `dev-loops-run` line then runs. `test/extension-pi-readonly-role-gate.test.mjs` pins the Pi fixtures, the parity of the Pi pull matcher with `parseSanctionedPullLine`, and the agreement of the source agents, generated `.claude` assets and Pi mapping.

The `tool_call` handler only fires when the dev-loops extension is loaded in the *calling* session, and pi-subagents never loads ambient extensions into a foreground (`async: false`) child — the shipped gate fan-out shape. Resolving the role from the `active_agent` tag is therefore necessary but not sufficient on its own: `extension/required-child-extensions.ts` registers the extension itself as a required child extension for its own session (`pi-subagents/required-child-extensions`, on `session_start`, disposed on `session_shutdown`), so every child of a dev-loops session loads the same `tool_call` handler and resolves its own tag. The registration is requested with `requireForAllRunners`, so a placement that cannot load the extension (an external CLI/job runner or a remote machine) is refused instead of running ungated; that flag exists from pi-subagents 0.75, and on 0.68–0.74 the older non-mandatory form is retried and still gates every native child. The registration API itself (`pi-subagents/required-child-extensions`) exists only from pi-subagents 0.68: below that floor the subpath does not resolve, the extension is never registered, and the child runs without the `tool_call` gate. The `pi-subagents` import is a guarded optional import resolved from bounded `node_modules` roots, so an environment without pi-subagents — including the Claude Code harness, which never loads this file — is unaffected. `test/extension-pi-required-child-extensions.test.mjs` pins the bounded root resolution, the registration shape and the `session_start`/`session_shutdown` wiring; the live Pi dispatch smoke in the PR records the end-to-end gate.

The default container image keeps its `pi-subagents` pin (`Dockerfile` `PI_SUBAGENTS_VERSION`) at or above the supported floor, 0.91. That floor is above the 0.75 mandatory-runner floor. A pin below the 0.68 registration floor leaves `pi-subagents/required-child-extensions` unresolvable, so a dispatched judge or reviewer child in that image would run ungated; `test/extension-pi-required-child-extensions.test.mjs` fails closed on such a pin.

A read-only child loads the whole extension, so the extension keeps its mutation-capable post-merge hooks (`tool_result`, `user_bash`, `agent_end`) inert in any read-only session — a restricted role or the unresolved fail-closed role. `isMergeCapableCommand` splits shell segments without quote awareness, so a reviewer's allowed read form such as `grep '; gh pr merge 42 ;' README.md` would otherwise be misread as a merge and queue post-merge updates, main-checkout sync and cleanup even though no merge ran. The `tool_call` gate already denies a read-only session any real merge, so those hooks have nothing legitimate to do there. `test/extension-pi-readonly-role-gate.test.mjs` pins the inert hooks.

## Bash-gate deny rules

The Bash-gate deny rules live in one harness-neutral module, `packages/core/src/loop/bash-gate-decisions.mjs` (`decideBashGateDeny`). The Claude Code PreToolUse seam consumes the full rule set. The table below gives the Pi state of each rule. On Claude Code, `.claude/hooks/pre-tool-use-bash-gate.mjs` gathers the facts and decides through its vendored sibling `.claude/hooks/_hook-decisions.mjs`, generated from `packages/core/src/claude/hook-decisions.mjs` by `scripts/claude/generate-claude-assets.mjs`, which delegates to the shared module. A rule whose body reads only the command string and the injected facts belongs in the shared module.

A deny of the shared module that this table does not list is Claude-only.

| Rule or deny id | Pi | Reason |
|---|---|---|
| `RAW-GH-PR-MERGE-BYPASS` | Enforced | A merge cannot be undone. |
| `SUBAGENT_HARNESS_CLI` | Enforced already | ADR 3897 |
| `STOP-HUMAN-MERGE-001` | Claude-only | The raw merge is blocked under `RAW-GH-PR-MERGE-BYPASS`, and the merge wrapper refuses under `humanMergeOnly`. |
| `GATE-COMMENT-DRAFT-REQUIREMENTS` | Claude-only | A ready flip can be reversed, and the merge wrapper checks the draft gate evidence again. The existing check of a ready flip that the operator types stays. |
| `OPS-DRAFT-FIRST-PR` | Claude-only | A pull request can be turned back into a draft. |
| `OPS-NO-INLINE-INTERPRETER` | Claude-only | The form is a recoverable deviation, and guidance covers it. |
| `COPILOT-FOLLOWUP-WAIT-TOOLS` | Claude-only | The rule rests on the exit notification of a background command (ADR 0244). Pi `bash` runs no background command. |
| `OPS-NO-TIMEOUT-WRAPPER` | Claude-only | The rule protects the permission allow rules of Claude Code. Pi has no permission prompt. |
| `OPERATOR-DECISION-RECORDER` | Claude-only | The recorder itself refuses under Pi (ADR 0295). |
| `COORDINATOR-VERIFY-BOUNDARY` | Claude-only | The rule needs an opt-in flag that is documented for Claude Code only. |
| `OPS-EDITOR-TOOL-WRITES`, `COORDINATOR_DELEGATION_BOUNDARY` | Claude-only | ADR 0328 decided it. |
| `WORKTREE-NO-STASH`, `WORKTREE-SUBAGENT-PUSH-GUARD`, `MAIN-AGENT-ORCHESTRATOR-PUSH` | Claude-only | The rule text binds Pi agents. The count holds no such call. |
| `ADR-TRIPWIRE-STANDING-WAIVER` | Claude-only | The sanctioned body writers refuse the line on every harness. |
| `SUBISSUE-NO-ADHOC-BYPASS`, `COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER`, `COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY`, `RAW-GH-WRAPPER-ONLY`, `SUBAGENT_EXTERNAL_WRITE` | Claude-only | These GitHub writes can be corrected afterwards. The count holds one such call. |
| `OPS-NO-PATTERN-KILL` | Claude-only | [Issue 2631](https://github.com/mfittko/dev-loops/issues/2631) adds the rule and rests on evidence from Claude Code lanes. |

"The count" is the replay of recorded Pi `bash` calls in ADR 3033, which also states the ceiling of the Pi raw-merge guard.

The module is pure, so each caller injects the facts its rules read — `command`, `role`, `repoSlug`, `managedRepoSlug`, `inManagedContext`, `humanMergeOnly`, `enforceCoordinator` and `readyGate`. A call that omits or mistypes any of them — `command` included, since every rule reads it — is refused fail-closed instead of defaulted, because a permissive default switches off the deny it backs (a defaulted `humanMergeOnly: false` fails STOP-HUMAN-MERGE-001 open). `readyGate` is the one fact whose "not probed" value carries meaning, so it keeps an accept for it: `null`, or an absent key, stays "not probed" — which still gates `gh pr ready` and still denies a raw merge — while any other value must be a `{ passed: boolean, error: string|null }` probe whose non-null `error` is a non-empty string (an absent `error` key and `error: ""` are both malformed, never "not probed", because both deny sites read the error for truthiness), so a malformed bag is refused naming the fact instead of degrading to "not probed". `BASH_GATE_RULES` is the pinned list of rule IDs in evaluation order, and `packages/core/test/bash-gate-decisions.test.mjs` asserts that exact list, every rule's exact reason string, and the evaluation order itself, so a reordered rule or a reworded reason fails the suite instead of shipping quietly.

Further Bash-gate denials carry no registered rule ID, so they stay out of `BASH_GATE_RULES`: the subagent ad-hoc external-write deny and the subagent `claude`/`pi` command deny (`decideSubagentHarnessCliDeny`). Their message names no registry rule, so listing them would mint rule IDs the rule registry (`skills/docs/required-rules.json`) does not own. Both live in the shared module and fire only from a subagent context (`role` non-null). The harness command deny ends with the `policy-hook: SUBAGENT_HARNESS_CLI` marker on Claude Code and on Pi: skip the command, read a version or flag fact in the public documentation, and hand back only a step that needs a session. The Bash gate denies no command for naming the merge wrapper (ADR 4533); the [merge-owner grant](#merge-owner-grant-in-the-merge-wrapper) is the boundary. Any actor except a read-only role may run `scripts/github/unresolve-review-thread.mjs` (ADR 4121, which amends ADR 0231). The read-only roles are the judge on Claude Code, and the judge, the review role and an unresolved role on Pi (`BASH_RESTRICTED_ROLES`); the judge stays denied on Claude Code through `JUDGE_READ_BOUNDARY`.

`OPS-NO-PATTERN-KILL` (owner: [Copilot loop operations](./copilot-loop-operations.md)) reads the command string, `inManagedContext`, `managedRepoSlug` and `repoSlug`, so it lives in the shared module.

`OPERATOR-DECISION-RECORDER` (registered in `skills/docs/decision-record-contract.md`, ADR 0295) is a registered rule. It sits in `BASH_GATE_RULES` after `OPS-NO-TIMEOUT-WRAPPER` (the `timeout`-wrapped sanctioned-command deny, registered in `skills/docs/copilot-loop-operations.md`, actor-independent) and carries its own `ruleId`: it denies `decision record` from any subagent (`role` non-null) and every spelling other than the plain prefix form `dev-loops-run` followed by `cli/index.mjs decision record ...` (the `--repo-root` form is denied until a live session verifies its ask pattern, ADR 0295).

Marker maps: `withHookMarker` in the shared module is the only builder of the `policy-hook:` and `stop:` lines. `POLICY_HOOK_COMPLIANT_FORMS` and `TERMINAL_STOP_REASONS` hold the ids that Claude Code hooks read. The Pi read-only guard also calls `withHookMarker`, and passes `PI_POLICY_HOOK_COMPLIANT_FORMS` from `extension/readonly-role-gate.ts` as `harnessForms`. An id in none of the three maps throws in every harness. Put new code and data that no Claude Code hook reaches in a module outside the mirrored hook sources, and put a Pi-only compliant form in the Pi map. A change to either place changes no mirrored `.claude/hooks` file, so it needs no hook diff approval.

### Merge-owner grant in the merge wrapper

The merge wrapper refuses a merge run that holds no main-session grant (`merge_owner_required`, [merge preconditions](./merge-preconditions.md#sanctioned-merge-wrapper-issue-1939), ADR 3897). Coverage per harness:

- Claude Code: `CLAUDECODE=1` switches the requirement on, and the PreToolUse Bash hook writes the grant for a main-session call. `test/contracts/pre-tool-use-bash-gate-merge-pr.test.mjs` pins the writes.
- Pi: a non-empty `PI_SESSION_ID` switches it on, and the `tool_call` handler writes the grant for an untagged main session. `test/extension-pi-readonly-role-gate.test.mjs` pins the writes.
- Codex: there is no hook and no writer. A verified native Codex child without either marker is refused. A Codex main thread is not checked. A Codex child that inherits a Claude Code or Pi marker needs a grant.

A subagent command whose command word is `claude` or `pi` is denied on Claude Code (`decideBashGateDeny`) and on Pi (`tool_call`, any session with a role). Pi also denies such a session a `write` or `edit` of a path in the approval directory, a `bash` or `powershell` command that names the directory, an `output` or `sessionDir` path in it on `subagent` or any `subagent_*` tool, and every `bash` or `powershell` command while the session cwd is inside it. On Claude Code the approval guard hook covers writes, edits and Bash mentions. Codex has neither deny.

`test/github/merge-pr.test.mjs` pins the requirement and the refusal for each case.

### Operator decision recorder on Pi

The recorder rests on a per-call permission prompt, which is a Claude Code feature: the shipped `permissions.ask` rules in `.claude/settings.json` prompt the operator before every call, in default and auto mode. Pi has no permission prompt and runs no Claude Code Bash hook. The recorder therefore runs only when `CLAUDECODE=1` is set (`CLAUDE_HARNESS_MARKER`). Under Pi it refuses with `reason: harness_without_permission_prompt` and names the fallback: the operator posts the decision comment by hand, as before. This is the one path where a skill or contract may tell the operator to post by hand. The Pi path stays manual until Pi has a per-call approval surface. A Pi session can set `CLAUDECODE=1` itself, so the check guards against accident and is not a security boundary. `test/github/record-operator-decision.test.mjs` runs the recorder under both environments.

### Operator light-track grant on Pi and Codex

This section covers both operator grants: the light-track grant (`GATE-EXEC-PROPORTIONALITY`, ADR 4190) and the round grant past the gate round cap (`GATE-EXEC-CAP-BRAKES`, ADR 4213). The PostToolUse ask hook creates each grant, and only Claude Code runs it. Pi and Codex have no ask hook, so a Pi or Codex session creates neither grant. On a host that holds the approval key, both refusals name the Claude Code session route (ADR 4223): the operator answers the filled question in a Claude Code session with the dev-loops hooks on the same host and account, and the lane then reruns the refused step. Grant records are host-wide, and the readers do not check the session that wrote a record. No terminal command creates a grant. For the light-track grant, verification is harness-agnostic: it depends on the approval key and on nothing else, so any process that can read the key (a Pi merge on a keyed host included) verifies a grant, and a host without the key grants nothing at dispatch and post time and takes the full gates. The keyless merge-time check (the `gate-evidence` CI runner and any host without the key) accepts the trusted-author `approve light-track` audit comment while every floor passes. A Pi or Codex session on a keyless host therefore always runs the full gates at dispatch and post time, and only the keyless merge-time check, the CI check included, accepts the audit comment. `test/github/light-track-grant.test.mjs` and `test/github/light-track-fanout-enforcement.test.mjs` cover the keyed and keyless readers. A host without the key gets no round grant at any boundary, the CI check included (`GATE-EXEC-CAP-BRAKES` names its exits).

### Copilot disposition question on Pi and Codex

The PostToolUse ask hook posts the Copilot body-disposition `operator` marker from an exact `Yes` to the Copilot disposition question (ADR 3300), and only Claude Code runs it. Pi and Codex have no ask hook. Under them the operator posts the marker line by hand, taking it from `copilotBodyDispositionRequired.markerLine`. The marker reader (`resolveCopilotBodyDisposition`) is harness-agnostic and reads both the hook-posted and the hand-posted comment. `test/github/copilot-body-disposition-node-id.test.mjs` covers the reader and `test/github/ask-merge-approval.test.mjs` covers the hook.

### Start and filing questions on Pi and Codex

The PostToolUse ask hook records an exact `Yes` to the start and filing questions of `ARTIFACT-TRIAGE-START-ORDER` in [artifact authority](artifact-authority-contract.md#triage-and-start-order), and only Claude Code runs it. Under Pi and Codex `issue triage --confirm` reads the operator answer file instead, and under Claude Code an answer file alone is refused. The confirmation comment and `loop startup` are harness-agnostic. `test/github/triage-issue.test.mjs` and `test/loop/resolve-dev-loop-startup.test.mjs` cover all three harnesses. `issue create` reads the yes to a filing the same way, and `test/github/create-issue.test.mjs` covers all three harnesses.

### Claude-edge Bash-gate rules outside the shared module

The Claude PreToolUse seam keeps two Bash-gate rules the shared module does not own, because they key on Claude role machinery with no equivalent outside that seam:

- The `judge` command restriction: the judge may run only its dispatched work-order pull line, the two template pull forms of ADR 2482 (`--role <role> <executionIdentity>` and `--role <role>`), its `check-judge-decision.mjs` line and read-only search commands (`grep` and `rg` with read-only flags in any order, `git show`, `git diff`; ADR 0269, ADR 4533). On Pi the existing read-only role gate (#2509) in `extension/readonly-role-gate.ts` holds the judge to the pull and check lines only (the Pi judge searches with its native read, grep and find tools), resolved from the `active_agent` tag, rather than through the shared module.
- The `fixer` sanctioned-pull-line and grant-binding boundary: Claude-only, and an accepted, pre-existing carve-out — it predates the shared deny decision. The grant binding is keyed on the Claude hook's `agent_id`, which the Pi `tool_call` payload does not carry. On Pi the fixer is an unrestricted roster role, so only the raw-merge guard, the `claude`/`pi` deny and the approval-directory deny bound it.

## Project agent set on Pi

`.pi/agents` is an untracked, gitignored directory (decision record 0173, amending the layout convention from issues 1606 and 1655). `provision-worktree.mjs` renders the Pi-valid copies of `agents/*.agent.md` into it on worktree create and reuse. The `tool_call` handler runs the `agent_set_not_rendered` check only in a dev-loops checkout and reads nothing in any other repo. There it refuses a `subagent` launch when a file the render itself writes (a `*.agent.md` name found in the packaged agents source directory) still lists `search` or `execute`. No global copy is checked (operator decisions: https://github.com/mfittko/dev-loops/issues/2865#issuecomment-6299207997 and https://github.com/mfittko/dev-loops/issues/2865#issuecomment-6300286134). The Pi `session_start` handler also renders `.pi/agents` from `agents/` when the project root is a dev-loops checkout (`package.json` names `dev-loops` and an `agents/` directory exists). The project root is the nearest ancestor of the launch cwd holding a `.pi` or `.agents` directory (the walk Pi uses; `.git` does not stop it, the home directory does: `~/.pi` and `~/.agents` never make it a project), else the launch cwd. Never restore a symlink at `.pi/agents`. The `agent_set_not_rendered` preflight cannot read Pi's project-trust state, so it cannot tell whether Pi loads the project agents in `.pi/agents`; its refusal text says so. The sources keep the neutral vocabulary and the Claude assets are unchanged.

<!-- pi-only -->
Direct `subagent`, `subagent_resume` and `subagent_workflow` calls retain the whole-set `agent_set_not_rendered` check. A resume and a workflow call name no agent, so they get no other check. Fresh workflow children that emit `subagent_launch` inspect only the selected packaged project file, so an unrelated stale file does not block them. Availability checks apply to fresh direct calls, including from children that load this extension, and to these fresh workflow launches. Pi-subagents does not register `subagent_launch` in a child session, so workflows started there are not covered. Launches that emit no tool call and workflow resumes are also outside these availability checks.

The availability checks use the selected packaged project file only if its real path is inside the rendered directory. An existing selected file there without a complete frontmatter block is treated as unreadable (`agent_set_not_rendered`); an absent file does not block. With explicit `options.machine` placement, the preflight inspects the session project because the launch `cwd` refers to the destination. Direct calls with `agentScope: "user"` (at the top level or in `options`) skip availability checks but keep the whole-set check, including refusals for raw-source symlinks. The extension does not discover user or consumer agents and shares the existing project-trust ceiling.

The preflight refuses with `unsupported_child_tools` when the selected file lists tools absent from `pi.getAllTools()`, naming the file and missing tools. When `subagent_reply` is missing, the refusal adds that dev-loops needs pi-subagents 0.91.0 or later and names the install command. It refuses before the child starts with `model_not_enabled` when the dispatch `model` override (or the rendered `model:` pin if the override is unset or blank) cannot resolve against `ctx.modelRegistry.getAvailable()`. Inheritance passes without a lookup. Matching honors exact IDs, provider qualification, the session provider for ambiguous bare IDs, and pi-subagents' separator, case, and date normalization. The check tries a literal ID before removing a recognized thinking suffix; an unknown suffix stays part of the ID. The full catalogue identifies provider prefixes even when a provider is unavailable; neither `enabledModels` nor `ctx.scopedModels` determines availability. To recover, enable the missing tools or model provider in Pi, use an available provider-qualified model, or correct the packaged allowlist or `.devloops` model pin and re-render.
<!-- /pi-only -->

## Recorded Claude-only additive surfaces

- Loop board mod (`.claude/hooks/loop-board.mjs`, declared under `modules` in `.claude/hooks/hooks.json`): a Claude Code pane and toasts behind the `loop-board` slash command. Claude-only and additive. It projects the output of the harness-agnostic `loop board` command and changes no Pi behavior. Pi has no equivalent UI.
- Agent rows (the `AgentRow` render hook in `.claude/hooks/loop-board.mjs`, active in every session that loads the plugin) and the unit in the Claude coordinator and fixer dispatch descriptions: Claude-only and additive. The Pi and Codex dispatch payloads keep their bytes.

## Non-goals

- No new or expanded CI matrix: `bun run verify` (which CI runs on every pull request) already covers `test:assets`, `test:extension`, `test:scripts`, `test:core`, `test:docs`, and `test:dev-loop`. Only `bun run smoke:headless` stays manual/local-only.
- No bespoke cross-harness enforcement script: the named suites that CI runs on every pull request satisfy the coverage bar.
- No rewriting of existing harness-specific code as part of adopting this contract.

## Cross-references

- [AGENTS.md](../../AGENTS.md)
- [Dev Loop Skill](../dev-loop/SKILL.md)
- [Public Dev Loop Contract](public-dev-loop-contract.md)
