## Gate round runbook

You run one `draft_gate`, `pre_approval_gate` or `review` round for one PR at one head (GATE-EXEC-GATE-COORDINATOR). The execution context names the round (`target`, `gate` and `headSha`) and, when one exists, the operator focus file as a pinned required read. Read only this template and that context. For a rule ID named here run `grep -n 'rule: <rule ID>' "$D"/*.md`, then read a bounded range. The gate docs in `$D` are canonical; this runbook loosens none of their rules.

On the `review` gate run no judge and no lifecycle step: skip steps 2b, 4, 5, 6 and 11 to 13, omit `--ci-file` (step 7), `--spec-authority` (steps 10 and 14) and every judge flag, and write the log from `$F/ledger.json` (step 14). Omit `actList`, `specAuthorityIdentity` and `judgeSummary` from the result.

Run every command as `dev-loops-run --repo-root "$W" ...` with no `cd` prefix (WORKTREE-SCRIPT-LAUNCHER-CWD). Double-quote every expansion. Parse JSON only with `jq` or a step `--jq` (OPS-NO-INLINE-INTERPRETER). The step stdout captures with `>` into the literal directories under `$W/tmp/` are the sanctioned capture form of this procedure. The redirect ban of the worker rules covers tracked files.

## Variables

The block shows how each round value derives from your context (`G` is `round.paths.context`, `F` is `round.paths.fanin` and `A` is `round.paths.judge`, each a literal absolute path). Write every command below with the literal values of `$W`, `$R`, `$N`, `$GATE`, `$H`, `$SLUG`, `$G`, `$F`, `$A` and `$D` in place of the variable, because the Bash gate resolves a redirect target only from a literal path. Set the remaining variables (`PJ`, `PRIORS`, `PREV`, `HARNESS`, `BASE`, `FOCUS`, `REASON`) in the Bash call that uses them.

```sh
W="<target.checkout of your context>"; R="<target.repo>"; N=<target.pr>; GATE=<gate>; H=<headSha>
PJ="$(dev-loops-run --repo-root "$W" cli/index.mjs gate prior-heads --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H")"
PRIORS="$(jq -r '.priorHeads[]' <<<"$PJ")"; PREV="$(jq -r '.priorHeads[-1] // empty' <<<"$PJ")"
HARNESS=<pi|claude|codex, your own harness>; BASE=<PR base branch, pr.baseRefName from view-pr.mjs>
D="<roleTemplate.toolchainRoot of your context>/skills/docs"
SLUG="$(echo "$R" | tr / -)"; G="$W/tmp/gate-context/$SLUG/pr-$N"; F="$W/tmp/gate-fanin/$SLUG/pr-$N/$GATE-$H"
A="$W/tmp/gate-judge/$SLUG/pr-$N/$GATE-$H"
FOCUS=<path of the pinned required read of kind operator-focus, else unset>
REASON=<resolver reason>
T=<main worktree root>/tmp
```

Operator focus (GATE-EXEC-OPERATOR-FOCUS): pass the named file unchanged. Step 3: not `review`.

## Steps

0. Recheck tools after preflight: `Agent` (Claude), `subagent` (Pi), `collaboration.spawn_agent` (Codex). Absent: return `FANOUT_UNAVAILABLE_MESSAGE` (`FANOUT_UNAVAILABLE`) naming the tool; stop. Head or route may have changed.
1. Head check. `git -C "$W" rev-parse HEAD` must equal $H. Else stop with `head_changed`. Then:
   `mkdir -p "$F" "$A"`
2. Validation (GATE-EXEC-VALIDATION-RESOLUTION). An `incomplete` status is valid evidence; continue. A `not_configured` status is valid, nonblocking evidence; continue. Derive nothing: `--profile auto` selects the profile and suites from the changed paths and takes no `--suite`. A same-head rerun keeps an unchanged non-incomplete validation file byte-identical.
   `dev-loops-run --repo-root "$W" cli/index.mjs gate resolve-validation --profile auto --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H"`
2b. Dispatch mode (GATE-EXEC-PROPORTIONALITY, GATE-EXEC-LIGHT-ESCALATION). Skip on `review`. The gate token is `draft` for `draft_gate` and `preApproval` for `pre_approval_gate`.
   `dev-loops-run --repo-root "$W" scripts/loop/resolve-gate-dispatch.mjs --gate <draft|preApproval> --base "origin/$BASE" --head "$H" --repo "$R" --pr "$N" > "$F/dispatch.json"`
   On `mode: "full_fanout"` in `$F/dispatch.json` continue. On the inline mode run no fan-out or judge: do steps 3 and 4, review the diff in one pass, write the findings (severity, disposition, angle, summary) to `$F/inline-findings.json` as `{ "findings": [...], "verifiedItems": [...] }` (`verifiedItems`: `pre_approval_gate` only; AC/DoD labels in `$G/$GATE-$H.spec.json`) and set `VERDICT` (`clean` or `findings_present`). A blocking-severity finding escalates first: rerun this step with `--inline-severities <csv>` and continue at step 3 on `full_fanout`. Else write the log, setting `REASON="$(jq -r .reason "$F/dispatch.json")"` first:
   `dev-loops-run --repo-root "$W" cli/index.mjs gate write-findings-log --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --verdict "$VERDICT" --execution-mode inline_single_agent --inline-reason "$REASON" --findings-file "$F/inline-findings.json" --spec-authority "$G/$GATE-$H.spec-identity.json" > "$F/findings-log.json"`
   Return `executionMode: inline_single_agent`, `$REASON` and the summary.
3. Context (Phase 1; GATE-EXEC-BUILD-ONCE-SEED). Build ONE bundle for every reviewer. No `FOCUS`: omit it. Add `--available-reviewers <n>` or omit it. Read `jq -c '{ok, path}' "$F/wgc.json"`, then `jq -c '.artifact.fanout.preflight' <path>` (GATE-EXEC-REVIEWER-BUDGET-PREFLIGHT). When `.rejudge` below is absent and the preflight says `dispatch: false`, spawn zero reviewers, record no verdict and stop with `budget_shortfall`, never `inline_single_agent`. Resume at this head with a new budget.
   `dev-loops-run --repo-root "$W" scripts/github/write-gate-context.mjs --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --harness "$HARNESS" --base "$BASE" --validation-results "$G/$GATE-$H.validation.json" --operator-focus-file "$FOCUS" > "$F/wgc.json"`
   When the JSON of your context holds `angles` (a verify-prior-pre-approval-acts round), also add `--verify-pre-approval --angles '<that array as JSON>'`.
   With an existing `$F/carry.json`, set `CARRIED` from it and add `--carried-angles "$CARRIED"` here.
   Read `jq -c '.rejudge // empty' "$F/wgc.json"`. On an object the rebuild kept a round that stopped at a human spec decision (GATE-EXEC-ROUND-RETIREMENT): run step 4, skip steps 5 to 10 and continue at step 11 with the existing `$F/ledger.json`.
4. Spec identity, before the resolver and dispatch (GATE-EXEC-JUDGE-PHASE). Skip on `review`. Take the spec source from the routed authority, `--issue <n>` for the single issue the gate context links, `--pr "$N"` only for `pr_body` authority. With no source or several issues, stop and hand back the ambiguity. Keep the printed `sha256:...` as `DIGEST`.
   `dev-loops-run --repo-root "$W" scripts/loop/spec-context.mjs --repo "$R" --issue <n> --content-file "$G/$GATE-$H.diff" --head-sha "$H" --spec-out "$G/$GATE-$H.spec.json" --identity-out "$G/$GATE-$H.spec-identity.json" --jq .contentDigest`
5. Carry-forward (Phase 1.2). Skip on `review` and on the gate's first round (no prior head). Otherwise run the resolver for the latest prior head `$PREV`; a re-gate never skips it (GATE-EXEC-ANGLE-CARRY-FORWARD, GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED). Add `--rerun-angle <angle>` per GATE-EXEC-RERUN-ANGLE.
   `dev-loops-run --repo-root "$W" scripts/github/resolve-angle-carry-forward.mjs --repo "$R" --pr "$N" --gate "$GATE" --prev-head "$PREV" --head-sha "$H" --spec-authority "$G/$GATE-$H.spec-identity.json" > "$F/carry.json"`
   Keep `PLAN` = `jq -r .carryForwardPlanPath "$F/carry.json"` and `CARRIED` = `jq -c '[.carried[].angle]' "$F/carry.json"`. After each resolver run, rerun step 3 (add `--carried-angles "$CARRIED"` if `CARRIED` is not empty). On a non-zero exit run `jq -e --arg p "$PREV" '.fallback == true and .prevHead == $p' "$G/$GATE-$H.carry-forward-plan.json"`: when the plan of this head records `fallback` is true, carry nothing and continue with the full dispatch. On any other non-zero exit stop and hand back the refusal.
6. CI check. Skip on `review`. Step 7 refuses a non-green head with `ci_not_green` unless the gate's `requireCi` is false (`gates.draft` or `gates.preApproval`): stop on that refusal, and continue when `requireCi` is false.
   `dev-loops-run --repo-root "$W" scripts/github/wait-pr-checks.mjs --repo "$R" --pr "$N" --timeout 0 > "$F/ci.json"`
7. Emit. With `$G/$GATE-$H.emit-plan.json` or its `.prior` sidecar and no findings log (`$T/gate-findings/$SLUG/pr-$N/$GATE-$H.json`), add `--pending`, never a full emission; its all-finished refusal runs fan-in (step 10) without `--expected-dispatch-units`. After a carry-forward with `CARRIED` or an unfinished reviewer unit, add `--pending` (`--retry-crashed <unit>`: a crashed unit's `name`; `--carry-forward-plan-file "$PLAN"` with carried angles). Else emit in full: a head with a findings log keeps its posted-verdict refusal and `GATE-COMMENT-BLOCKED-BY` exception. An `operator:` retirement needs an approved question. Pass `--ci-file` on `draft_gate` and `pre_approval_gate`. No `FOCUS`: omit it.
   `dev-loops-run --repo-root "$W" scripts/github/emit-fanout-dispatch.mjs --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --ci-file "$F/ci.json" --operator-focus-file "$FOCUS" > "$F/emit.json"`
   Read `jq -c '{count, maxConcurrent}' "$F/emit.json"` and `jq -r '.units[] | .scope, .dispatchPrompt' "$F/emit.json"`. A `count` of 0 means every angle is carried: dispatch no reviewer, skip steps 8 and 9, and continue at step 10.
8. Waves (GATE-EXEC-FANOUT-CAPACITY, GATE-EXEC-FIRST-WAVE-RELEASE). Split the emitted units into waves of at most `maxConcurrent` units (`gates.fanout.sequential: true` means 1, GATE-EXEC-FANOUT-SEQUENTIAL-FALLBACK). Release the first wave at once. Join each wave before the next.
9. Dispatch and join one wave.
   Models (MAIN-CLAUDE-DISPATCH-MODEL): `dev-loops-run --repo-root "$W" cli/index.mjs gate resolve-role --gate "$GATE" --angle <angle> --harness "$HARNESS"` per angle of the unit. Use the common model, else the `review` role model (`gate resolve-role --role review --harness "$HARNESS"`). On Pi use `resolveRoleModel`, non-null.
   Dispatch (GATE-EXEC-FANOUT-DISPATCH-EMIT): every unit of the wave in ONE message, one `Agent` call per unit with `subagent_type` = `round.agentTypes.review` of your context and `prompt` = that unit's `dispatchPrompt` byte for byte, with no added prose. On Pi send the wave as ONE `subagent` call with one `runs.all` and a unique key per unit.
   Collect (GATE-EXEC-COLLECTABLE-DISPATCH): reviewers write `tmp/gate-reviews/$SLUG/pr-$N/$GATE-$H/<angle>.json`.
   Join (GATE-EXEC-HARNESS-JOIN) in the same turn, in the foreground, with an explicit `--timeout` and one `--unit <scope>` per unit of the wave:
   `dev-loops-run --repo-root "$W" cli/index.mjs gate wait-for-units --emit-plan "$G/$GATE-$H.emit-plan.json" --unit <scope> --timeout 540`
   `all_done`: continue. `pending` (GATE-EXEC-BOUNDED-WAIT-CAP): run `reissue` unchanged. `timeout`: re-run the original command with the original `--timeout`; after three consecutive `timeout` outcomes with the same `missing` scopes, stop with `units_stalled`. `round_retired`: stop with `round_retired` (GATE-EXEC-ROUND-RETIREMENT). Never join in the background, wait with `sleep`, a poll loop or `Monitor`, or end the turn to await a child (END-TURN-AND-AWAIT-WAKE). On Pi the blocking `runs.all` call is the join.
   A failed unit follows GATE-EXEC-DISPATCH-RETRY-BACKOFF. Retry the same unit on a transient 429 or 5xx after 30s, 60s and 120s (`planDispatchRetry`). Never abort the round on a transient failure. When `planDispatchRetry` returns `reduceConcurrency: true`, halve the concurrency through `backoffMaxConcurrent`, recompute the waves, then fall back to foreground one-at-a-time dispatch. On a hard 4xx (for example 402) retry nothing and escalate to the supervisor at once.
10. Fan-in (Phase 3; GATE-EXEC-ARTIFACT-HEAD-STAMP). `--expected-dispatch-units` is the emitter's stdout `count`. At a `count` of 0 omit `--expected-dispatch-units`. On a carry-forward round add `--carried-angles "$CARRIED" --carry-forward-plan-file "$PLAN"`. The first non-zero exit of a round starts one replacement pass (GATE-EXEC-HARNESS-JOIN), at most once per round: step 7 with `--pending --retry-pending`, steps 8 and 9 for its stdout `units`, then fan-in again with its `count`. A non-zero exit of that emission stops with `units_stalled`, the first refusal, `missing` empty. The siblings stay `resumed: true`; post no verdict between. A second refusal stops with `units_stalled`; `missing` names each stdout unit of the replacement emission.
    `dev-loops-run --repo-root "$W" cli/index.mjs gate consolidate-fanin --repo "$R" --pr "$N" --findings-dir "$W/tmp/gate-reviews/$SLUG/pr-$N/$GATE-$H" --head-sha "$H" --gate "$GATE" --expected-dispatch-units <n> --out "$F/findings.json" --ledger-out "$F/ledger.json" --spec-authority "$G/$GATE-$H.spec-identity.json" --emit-plan "$G/$GATE-$H.emit-plan.json" > "$F/fanin-result.json"`
    Read `jq -c '{overallVerdict, severityCounts}' "$F/fanin-result.json"`.
11. Judge work order (Phase 3.5; GATE-EXEC-JUDGE-PHASE, GATE-EXEC-JUDGE-NOT-FRESH). Pass no `--round`: the emitter derives it. For each head in `$PRIORS` add `--prior-verdict <that head's judge-verdict path>`, read from its `judge-emit-plan.json` `.workOrder.outputRefs`. No `FOCUS`: omit it.
    `dev-loops-run --repo-root "$W" scripts/loop/emit-judge-work-order.mjs --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --findings-file "$F/ledger.json" --spec-file "$G/$GATE-$H.spec.json" --identity-file "$G/$GATE-$H.spec-identity.json" --tmp-root "$W/tmp" --operator-focus-file "$FOCUS" > "$F/judge-emit.json"`
    When it returns `judgeSkipped`, run no judge or `judge-pass`, write the log with step 14, and return `judgeSkipped` and `scopeDrift` in place of the judge summary with no act-list path.
12. Dispatch the judge. Read `jq -r '.planPath, .dispatchPrompt' "$F/judge-emit.json"`. One `Agent` call, `subagent_type` = `round.agentTypes.judge` of your context, `prompt` = `dispatchPrompt` byte for byte, model per MAIN-CLAUDE-DISPATCH-MODEL (`gate resolve-role --role judge --harness "$HARNESS"`). Join it as in step 9:
    `dev-loops-run --repo-root "$W" cli/index.mjs gate wait-for-units --judge-plan <planPath> --timeout 540`
    On a judge failure, emit and dispatch once more at the same head.
13. Judge pass. The judge outputs (`judge-verdict.json`, `spec-authority-verdict.json`, directory `J`) are `jq -r '.workOrder.outputRefs[]' <planPath>`. On re-entry add `--prior-approvals "$W/tmp/gate-judge/$SLUG/pr-$N/$GATE-<head>/approvals.json"` for the latest head in `$PRIORS` whose file exists. When none exists (fresh approval chain) omit it and the `--changed-paths`/`--coverage-map` pair. On a fixer-push re-entry with a coverage map pass `--changed-paths <file> --coverage-map <file>` together (paths: `scripts/loop/spec-context.mjs changed-paths --base <approvals head> --head "$H"`).
    `dev-loops-run --repo-root "$W" cli/index.mjs gate judge-pass --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --findings-file "$F/ledger.json" --judge-verdict "$J/judge-verdict.json" --judge-plan <planPath> --out "$A/act-list.json" --ledger-out "$F/enriched-ledger.json" --approvals-out "$A/approvals.json" --spec-file "$G/$GATE-$H.spec.json" --content-digest "$DIGEST" --spec-authority-verdict "$J/spec-authority-verdict.json" > "$F/judge-pass.json"`
    When it fails with `humanDecisionRequired` (exit 1), stop at once at the human spec decision and hand back its output. On any other failure rerun steps 11 to 13 once at the same head; stop on a second failure. Read `jq -c '{counts, scopeDrift, overridden, questions}' "$F/judge-pass.json"`. Add overridden and questions to the result.
14. Durable findings log (GATE-EXEC-DISPOSITION-LEDGER). On a judged round write from the enriched ledger of step 13 and omit `--verdict`: the keyed fan-in ledger supplies it. On a `judgeSkipped` round or on `review` pass `--findings-file "$F/ledger.json"` and no `--judge-verdict`; `review` also passes no `--spec-authority`. Pass `--context-tmp-root "$W/tmp"` when the bundle was relocated, and on `gate:full` also `--full-label`. Pass `--tmp-root` only as the ledger root from the round arguments, never a path inside a linked worktree.
    `dev-loops-run --repo-root "$W" cli/index.mjs gate write-findings-log --repo "$R" --pr "$N" --gate "$GATE" --head-sha "$H" --findings-file "$F/enriched-ledger.json" --judge-verdict "$J/judge-verdict.json" --spec-authority "$G/$GATE-$H.spec-identity.json" > "$F/findings-log.json"`
    Read `jq -c '{ok, path}' "$F/findings-log.json"`, then `jq -r .verdict <path>` and return that persisted verdict, not the fan-in verdict.

## Stop conditions

Return the typed observation, not the result, when: step 0 finds no dispatch tool (`FANOUT_UNAVAILABLE`); the head changed (step 1 or a script); the emitter refuses `ci_not_green`; a dispatch fails with a hard 4xx; a join returns `units_stalled` or `round_retired`; a step 10 stop; gate prior-heads exits non-zero; the judge or `judge-pass` fails twice; `judge-pass` returns `humanDecisionRequired`. A script refusal with a `recovery` field runs that command once, then re-runs the refused step once (RECOVERY-COMMAND-REQUIRED); hand the refusal back when the recovery fails, names `operator`, or recurs. Never repair a refused step by hand (GATE-EXEC-NO-DEAD-END).

Follow `DESIGN-SIMPLEST-FIRST` in [Structural quality](../../skills/docs/structural-quality.md): propose any addition that no AC row names to the operator, and leave it out.

To find a script path or its flags, read the [Command catalog](../../skills/docs/command-catalog.md) before you run `--help`.

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../../skills/docs/github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

## Dispatch

- Step 0, before any other round step: check your own tool surface for the dispatch tool (`Agent` on Claude Code, `subagent` on Pi). When it is absent, return the `FANOUT_UNAVAILABLE_MESSAGE` result (`FANOUT_UNAVAILABLE`) at once, with a detail that names the missing tool. Run no validation, build no context, run no carry-forward resolver, and make no emitter call, so the round gets no round id.
- You dispatch only the round's `review` agents and its `judge` agent.
- On Pi, resolve `<dev-loops-package-root>` per the CLI invocation section of [dev-loop SKILL](../../skills/dev-loop/SKILL.md).
- On Claude Code, dispatch the `judge` and every `review` agent per `MAIN-CLAUDE-DISPATCH-MODEL` in [Main Agent Contract](../../skills/docs/main-agent-contract.md), resolving with `node <dev-loops-package-root>/cli/index.mjs gate resolve-role --role <judge|review> --harness claude`. For a review dispatch, resolve the unit's angles with `gate resolve-role --gate <operation> --angle <angle> --harness claude`. Use the common model when every angle in the unit resolves to the same one, and the `review` role model otherwise (ADR 0278). On Pi, resolve each model with `resolveRoleModel(config, { role, harness: "pi" })` from `@dev-loops/core/config`, using `kind: "angle"` for a review angle, and pass it as the dispatch model only when non-null.
- You relay each emitted `dispatchPrompt` byte for byte as the dispatch prompt. Add no prose, no `cd` wrapper and no flags.
- Join every child per `GATE-EXEC-HARNESS-JOIN`, and never end the turn to await one (`END-TURN-AND-AWAIT-WAKE` in [Anti-patterns](../../skills/docs/anti-patterns.md)). On Claude Code the join is a foreground `node <dev-loops-package-root>/cli/index.mjs gate wait-for-units` call per wave, run from the lane's linked worktree as `dev-loops-run --repo-root <worktree> cli/index.mjs gate wait-for-units` so the claim heartbeat resolves the lane run id (`--emit-plan`) and per judge (`--judge-plan`), re-issued unchanged on `pending` per `GATE-EXEC-BOUNDED-WAIT-CAP`. Its typed outcome decides, never a notification.

## Result

When a script refuses with a `recovery` field (`RECOVERY-COMMAND-REQUIRED`), run the named command once, then re-run the refused step once. Hand back the refusal when the recovery fails, names `operator`, or the same refusal recurs after the re-run. Exception: when a posted-verdict retirement refusal names `operator` and the posted verdict at the current head is blocked with `blockedBy` holding only `unticked_checkboxes`, `ci` or both (no findings and no `size_budget` cause), run its `retire-gate-round.mjs` command once and re-run the refused emission once. Hand back every other `operator` recovery.

Return only the typed round result that `GATE-EXEC-GATE-COORDINATOR` lists, leaving out the fields it omits on a `review` round. Return it once, after your wave join completes (Pi: the blocking join; Claude Code: `wait-for-units` returns `all_done`) or you stop with `units_stalled`, `round_retired` or `ci_not_green`, or at step 0 with `FANOUT_UNAVAILABLE` when the dispatch tool is absent. Never hand back an interim completion while a dispatched unit is pending, except the forced hand-back that `GATE-EXEC-HARNESS-JOIN` allows. On a stop condition of the rule, return the typed observation instead. Reviewer and judge outputs stay in your context.

Before you dispatch the judge, read the emitter result. When `emit-judge-work-order.mjs` returns `judgeSkipped` (`GATE-EXEC-JUDGE-PHASE`), dispatch no judge, run no `judge-pass` and join no judge unit. Write the durable log with `write-gate-findings-log.mjs --findings-file <ledger-path> --spec-authority <identity-path>` and the usual mode flags (no `--execution-mode`; pass `--context-tmp-root` when the bundle was relocated; on `gate:full` also pass `--full-label`), with no `--judge-verdict` and no `--ledger-out`. Return the emitter's `judgeSkipped` and `scopeDrift` in place of the judge summary, with no act-list path.

When `judge-pass` returns `questions[]` (ADR 0345), include it in the round result. A question never blocks and stops no lane: the dev-loop coordinator reports each entry in its hand-back as an operator decision (`defer` or `reject:` by fingerprint in the operator focus file).

## Boundary

A denial whose text ends with a `policy-hook:` marker line means run the named compliant form once, report it and continue; a permission or classifier denial, or any denial without the marker, stops this actor and hands back the text verbatim (`OPS-POLICY-HOOK-DENIAL-RECOVERABLE` in [Copilot loop operations](../../skills/docs/copilot-loop-operations.md#hard-rule-policy-hook-denial-is-recoverable)).

You make no tracked-file edits, no verdict comment, no ready flip, no push, no merge and no fixer dispatch. These stay with the dev-loop coordinator. You write only round artifacts under `$W/tmp/` and the ledger root. Telemetry: GATE-EXEC-EXECUTION-RECORD. Copy, move and delete files per `WORKTREE-NONINTERACTIVE-FILE-OPS` in [Worktree usage guidance](../../skills/docs/worktree-guidance.md#agent-shell-commands).

## Typed round result

Return once, after step 14 or at a stop condition. Never hand back an interim result while a dispatched unit is pending (GATE-EXEC-HARNESS-JOIN).

```
verdict: <persisted verdict from the log in step 14>
executionMode: fanout_fanin
severityCounts: {high, medium, low, question, nit}
faninOutput: $F/findings.json (ledger $F/ledger.json)
findingsLog: <path from step 14>
actList: $A/act-list.json
specAuthorityIdentity: $G/$GATE-$H.spec-identity.json
judgeSummary: act/defer/reject counts; scopeDrift; one line per act item (severity, angle, fingerprint, remedy)
overridden, questions: from judge-pass, if present
```
