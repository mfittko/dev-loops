---
name: "usability"
description: "Standalone usability study of one flow. Persona testers work from a goal in the running app, and the route writes one schema-valid report per tester."
allowed-tools: Read Bash Write Agent
user-invocable: false
---
<!-- GENERATED from skills/usability/SKILL.md by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate. -->


# Usability study

The [usability study contract](../docs/usability-study-contract.md) owns the stages, the rule catalog and the report schema. The study runs on request and blocks no transition. No stage writes product code.

## 1. Goals

Write each task of the `--flow` flow as a goal that a new user would have. A goal names the outcome only. Do not name a screen, a control, a selector or an order of actions, also when the `uiReview.flows` recipe or the diff holds them.

## 2. Briefs

`dev-loops-run cli/index.mjs loop usability-report brief --repo-root <checkout> --flow <name> --goal <text> [--goal <text>] [--personas <n>] [--stub <text>]`

Pass `--stub` once for each service that the target app replaces with a stub. For a flow that uses the camera or the microphone, also pass `--stub getUserMedia`. The output names the `runDir`, one `briefPath` and `reportPath` per persona, and `personasNotRun`.

## 3. Testers

Give each persona to one fresh general-purpose subagent of the harness, or to a fresh session on a harness without subagents. Do not use a dev-loops role agent. Run the testers one after another.

The tester input is the content of its `briefPath`, followed by these run facts and no task hint:

- Provision the candidate build: `dev-loops-run cli/index.mjs loop usability-provision --repo-root <checkout> (--pr <n> | --branch <name>) --out <runDir>/<persona>-candidate.json`.
- After the pass, remove it: `dev-loops-run cli/index.mjs loop ui-review-teardown --repo-root <checkout> --provision-result <that file> --confirm`.
- Then do the same for the baseline with `--branch <baseline branch>` and `<persona>-baseline.json`, and remove it too. The baseline is the PR base, or the default branch for a branch target without a PR. A stopped provision run also needs the teardown.
- If the candidate or the baseline cannot be provisioned, stop the study and report the recovery. Never fill in ratings for a build that did not run.
- For the action `fresh profile`, the profile directory is `<worktreePath>/tmp/usability-profile`, with `worktreePath` from the provision result.
- Put each `axeSkipReason` that `close()` returns into `environmentNotes`.
- Drive with `openUsabilityTester`, imported from the driver path that the tester input names into a script under `<runDir>`. Pass the parsed provision result as `provisionResult`, `boot.readyUrl` as `startUrl`, the viewport of the persona, and `<runDir>/captures/<persona>/<candidate|baseline>` as `outputDir`. `login()` signs in, `capture(name)` takes a viewport screenshot and `close()` ends the pass. When `getUserMedia` is a declared stub, pass `stubMedia: true`. Keep one driver process open for the whole pass of a build and give it one step at a time, so that you can read each screenshot before the next step. Opening the driver again counts as the action `relaunch`.
- For the action `new tab`, open a tab with `page.context().newPage()`, load the URL and call `capture(name, tab)`.

When a tester ends before it removed a build, first stop the driver process of that tester if it still runs. Then run the same teardown command for each of its provision result files whose build is still up, before another tester starts. Give a replacement tester new `--out` file names, for example `<persona>-candidate-2.json`.

## 4. Reports

Save the JSON object that the tester returns to a file under `<runDir>`, then run:

`dev-loops-run cli/index.mjs loop usability-report write --run-dir <runDir> --persona <id> --input <file>`

The route writes the report. A tester writes no report file. A refusal names each failing field. Give it to the same tester, save the corrected object and run `write` again.

## 5. Summary

Report the `runDir`, the report paths and `personasNotRun` to the operator. Judging and routing the findings is not part of this route yet.
