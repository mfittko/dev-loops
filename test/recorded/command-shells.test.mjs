// The record of the command shells (issue 4622). The slice that empties the runner's exception list deletes it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runGitFixture } from "../_helpers.mjs";

import { callsOf, CODE_ONLY, dummyValue, EXCEPTIONS, RECORD_PATH, requiredOptions, SUBCOMMANDS } from "../tools/record-command-shells.mjs";

const text = readFileSync(path.resolve(import.meta.dirname, "../..", RECORD_PATH), "utf8");
// A home or temporary path. The help texts name https://github.com/users/.
const LOCAL_PATH = /(?<!github\.com)\/users\/|\/home\/|\/private\/|\/var\/folders/iu;

test("the record holds the help and wrong-option call of each command, the help call of each subcommand, no excepted command and no local path", () => {
  const { commands, exceptions, codeOnly } = JSON.parse(text);
  assert.deepEqual(exceptions, EXCEPTIONS);
  assert.deepEqual(codeOnly, CODE_ONLY);
  assert.ok(Object.keys(commands).length >= 191, "commands");
  for (const [command, calls] of Object.entries(commands)) {
    assert.ok(calls["--help"] && calls["--no-such-option"], command);
    assert.ok(!Object.hasOwn(exceptions, command), command);
    for (const sub of Object.keys(SUBCOMMANDS[command] ?? {})) assert.ok(calls[`${sub} --help`], `${command} ${sub}`);
    for (const [args, { code, stdout, stderr }] of Object.entries(calls)) {
      assert.equal(typeof code, "number", `${command} ${args}`);
      if (!Object.hasOwn(codeOnly, command)) assert.ok(typeof stdout === "string" && typeof stderr === "string", `${command} ${args}`);
    }
  }
  // The commands that also run without a subcommand keep their options there.
  assert.ok(commands["scripts/loop/spec-context.mjs"]["--content-file"]);
  assert.ok(commands["scripts/projects/reorder-queue-item.mjs"]["--item"]);
  assert.match("at /Users/alice/x.mjs", LOCAL_PATH);
  assert.doesNotMatch(text, LOCAL_PATH);
});

const HELP = "run the script with --help to list the accepted flags";
const NO_HELP = "use only the flags the script documents";
const unknown = (flag, next = HELP, extra = {}) =>
  `${JSON.stringify({ ok: false, error: `Unknown argument: ${flag}`, recovery: `Rerun without ${flag} and any value given with it; ${next}.`, ...extra })}\n`;
const missing = (flag) => `Missing value for ${flag}\n<help>\n`;
const argumentError = (error) => `${JSON.stringify({ ok: false, error, hint: "run with --help for usage" })}\n`;
const focusMissing = (flag) => `${JSON.stringify({ ok: false, error: `Missing value for ${flag}`, recovery: "run with --help for the usage" })}\n`;

// The thread commands replace the text of the strict node:util parser, and every parser error names the usage.
const HINT = { hint: "run with --help for usage" };
const strictThreadDifferences = (command, options) => Object.fromEntries([
  [`${command} --no-such-option`, unknown("--no-such-option", HELP, HINT)],
  [`${command} --silent=false`, unknown("--silent=false", HELP, HINT)],
  ...options.map((option) => [`${command} --${option}`, `${JSON.stringify({ ok: false, error: `Missing value for --${option}`, ...HINT })}\n`]),
]);
const USAGE_HINT = "run with --help for usage";
const hinted = (error) => `${JSON.stringify({ ok: false, error, hint: USAGE_HINT })}\n`;
const refreshRefusal = (error) => `${JSON.stringify({ ok: false, error, recovery: "fix the arguments and run the script again" })}\n`;

// The listed differences of the recorded stderr, next to the `Unknown flag` text: the shared parser and the one
// unknown-option text.
const HEADLESS_HINT = "Usage: node scripts/claude/headless-dev-loop.mts [--issue <n> | --pr <n>] [--prompt <text>] [--claude-bin <path>] [--dry-run]";
const DIFFERENCES = {
  "scripts/claude/headless-dev-loop.mjs --help": unknown("--help", NO_HELP, { hint: HEADLESS_HINT }),
  "scripts/claude/headless-dev-loop.mjs --no-such-option": unknown("--no-such-option", NO_HELP, { hint: HEADLESS_HINT }),
  "scripts/docs/generate-command-catalog.mjs --no-such-option": unknown("--no-such-option"),
  "scripts/claude/generate-claude-assets.mjs --no-such-option": `${unknown("--no-such-option")}<help>\n`,
  "scripts/claude/headless-info-smoke.mjs --help": unknown("--help", NO_HELP),
  "scripts/claude/headless-info-smoke.mjs --no-such-option": unknown("--no-such-option", NO_HELP),
  "scripts/efficiency/audit.mjs --no-such-option": "Unknown argument: --no-such-option\n<help>\n",
  "scripts/efficiency/audit.mjs --silent=false": "Unknown argument: --silent=false\n<help>\n",
  "scripts/efficiency/audit.mjs --root": missing("--root"),
  "scripts/efficiency/audit.mjs --from": missing("--from"),
  "scripts/efficiency/audit.mjs --to": missing("--to"),
  "scripts/efficiency/audit.mjs --jq": missing("--jq"),
  "scripts/efficiency/audit.mjs --fields": missing("--fields"),
  "scripts/efficiency/lane-tokens.mjs --no-such-option": "Unknown argument: --no-such-option\n<help>\n",
  "scripts/efficiency/lane-tokens.mjs --start=false": "Unknown argument: --start=false\n<help>\n",
  "scripts/efficiency/lane-tokens.mjs --pr": missing("--pr"),
  "scripts/security/scan-staged-diff.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: "run with --help for usage" }),
  // The judge checker ignored a wrong option and printed its usage; it now refuses the option.
  "scripts/loop/check-judge-decision.mjs --no-such-option": { stdout: "", stderr: unknown("--no-such-option") },
  // The judge checker ignored a filter without its value; it now refuses it. The record holds the usage text.
  "scripts/loop/check-judge-decision.mjs --jq": { stdout: "", stderr: `${JSON.stringify({ ok: false, error: "Missing value for --jq" })}\n` },
  "scripts/loop/check-judge-decision.mjs --fields": { stdout: "", stderr: `${JSON.stringify({ ok: false, error: "Missing value for --fields" })}\n` },
  "scripts/loop/check-operator-focus.mjs --no-such-option": { stdout: unknown("--no-such-option") },
  "scripts/loop/check-operator-focus.mjs --silent=false": { stdout: unknown("--silent=false") },
  "scripts/loop/check-operator-focus.mjs --operator-focus-file": { stdout: focusMissing("--operator-focus-file") },
  "scripts/loop/check-operator-focus.mjs --jq": { stdout: focusMissing("--jq") },
  "scripts/loop/check-operator-focus.mjs --fields": { stdout: focusMissing("--fields") },
  "scripts/loop/check-refusal-recovery.mjs --no-such-option": "Unknown argument: --no-such-option\n<help>\n",
  "scripts/loop/check-retro-tooling.mjs --no-such-option": "Unknown argument: --no-such-option\n<help>\n",
  "scripts/loop/check-retro-tooling.mjs --transcript": missing("--transcript"),
  "scripts/loop/check-retro-tooling.mjs --jq": missing("--jq"),
  "scripts/loop/check-retro-tooling.mjs --fields": missing("--fields"),
  ...strictThreadDifferences("scripts/github/reply-resolve-review-thread.mjs", ["repo", "pr", "comment-id", "thread-id", "body-file", "disposition", "allowed-refs", "jq", "fields"]),
  ...strictThreadDifferences("scripts/github/unresolve-review-thread.mjs", ["repo", "pr", "thread-id", "jq", "fields"]),
  // The board and the checkpoint writer had their own parser texts.
  "scripts/loop/loop-board.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: "run with --help for usage" }),
  "scripts/loop/loop-board.mjs --repo": argumentError("Missing value for --repo"),
  "scripts/loop/loop-board.mjs --jq": argumentError("Missing value for --jq"),
  "scripts/loop/loop-board.mjs --fields": argumentError("Missing value for --fields"),
  "scripts/loop/checkpoint-contract.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: "run with --help for usage" }),
  "scripts/loop/checkpoint-contract.mjs --silent=false": unknown("--silent=false", HELP, { hint: "run with --help for usage" }),
  ...Object.fromEntries(["state", "notes", "reason", "repo", "pr", "merge-commit", "retro-context", "record-source", "jq", "fields"]
    .map((flag) => [`scripts/loop/checkpoint-contract.mjs --${flag}`, argumentError(`Missing value for --${flag}`)])),
  // The base refresh prints an argument refusal as its payload on stdout, now with the shared parser texts.
  "scripts/loop/refresh-pr-base.mjs --no-such-option": { stdout: refreshRefusal("Unknown argument: --no-such-option") },
  "scripts/loop/refresh-pr-base.mjs --silent=false": { stdout: refreshRefusal("Unknown argument: --silent=false") },
  "scripts/loop/refresh-pr-base.mjs --repo": { stdout: refreshRefusal("Missing value for --repo") },
  "scripts/loop/refresh-pr-base.mjs --pr": { stdout: refreshRefusal("Missing value for --pr") },
  "scripts/loop/refresh-pr-base.mjs --jq": { stdout: refreshRefusal("Missing value for --jq") },
  "scripts/loop/refresh-pr-base.mjs --fields": { stdout: refreshRefusal("Missing value for --fields") },
  "scripts/release/assert-gh-wire-release.mjs --no-such-option": "Unknown argument: --no-such-option\n<help>\n",
  "scripts/release/assert-core-dependency-version.mjs --help": "::error::Unknown argument: --help\n",
  "scripts/release/assert-core-dependency-version.mjs --no-such-option": "::error::Unknown argument: --no-such-option\n",
  "scripts/release/extract-changelog-section.mjs --no-such-option": "error: Unknown argument: --no-such-option\n\n<help>\n",
  "scripts/release/verify-release-approval.mjs --no-such-option": unknown("--no-such-option", HELP, { usage: "<help>" }),
  "scripts/release/verify-release-approval.mjs --silent=false": unknown("--silent=false", HELP, { usage: "<help>" }),
  "scripts/release/verify-release-approval.mjs --fields": unknown("--fields", HELP, { usage: "<help>" }),
  "scripts/loop/gh-calls.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: USAGE_HINT }),
  "scripts/loop/gh-calls.mjs --log": hinted("Missing value for --log"),
  "scripts/loop/gh-calls.mjs --jq": hinted("Missing value for --jq"),
  "scripts/loop/gh-calls.mjs --fields": hinted("Missing value for --fields"),
  // The two CI classifiers ignored a wrong option or a filter without its value; they now refuse it.
  "scripts/loop/inspect-run-viewer-ci-changes.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: USAGE_HINT }),
  "scripts/loop/inspect-run-viewer-ci-changes.mjs --jq": hinted("Missing value for --jq"),
  "scripts/loop/inspect-run-viewer-ci-changes.mjs --fields": hinted("Missing value for --fields"),
  "scripts/loop/rendered-artifact-ci-changes.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: USAGE_HINT }),
  "scripts/loop/rendered-artifact-ci-changes.mjs --jq": hinted("Missing value for --jq"),
  "scripts/loop/rendered-artifact-ci-changes.mjs --fields": hinted("Missing value for --fields"),
  // The two model commands took the unknown-option text of the parser of Node; they now name the shared one.
  "scripts/loop/ask-second-refiner.mjs --no-such-option": unknown("--no-such-option"),
  "scripts/loop/run-second-model-review.mjs --no-such-option": unknown("--no-such-option"),
  "scripts/loop/pi-intercom-listener.mjs --no-such-option": { stdout: unknown("--no-such-option") },
  // These two keep the strict parser and its texts; only the unknown option has the shared text.
  "scripts/loop/spec-lint.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: USAGE_HINT }),
  "scripts/loop/validate-coordinator-handback.mjs --no-such-option": { stdout: unknown("--no-such-option") },
  // The record ignored the inline value; the command now refuses it.
  ...Object.fromEntries(["assert", "claim", "handoff", "release", "status", "takeover"].map((sub) =>
    [`scripts/loop/pr-runner-coordination.mjs ${sub} --require-existing=false`, unknown("--require-existing=false", HELP, { hint: USAGE_HINT })])),
  ...Object.fromEntries(["verdict", "disposition", "rationale-file", "base", "body-file", "issue", "jq", "fields"].map((name) =>
    [`scripts/loop/record-pre-pr-review.mjs --${name}`, `${JSON.stringify({ ok: false, error: `Missing value for --${name}` })}\n`])),
  // The label command named no help in its recovery; it now has the shared unknown-option text.
  "scripts/github/create-label.mjs --no-such-option": unknown("--no-such-option", HELP, { hint: USAGE_HINT }),
  ...Object.fromEntries(["--no-such-option", "--merge-authorized=false", "--parallel=false"].map((arg) => [`scripts/loop/run-queue.mjs ${arg}`, unknown(arg)])),
  ...Object.fromEntries(["repo", "max-parallel", "redispatch-max-retries"].map((name) =>
    [`scripts/loop/run-queue.mjs --${name}`, `${JSON.stringify({ ok: false, error: `Missing value for --${name}` })}\n`])),
  // The help text changed on the base after the record: the PR files are read without the gh program.
  "scripts/loop/run-post-merge-actions.mjs --help": {
    stdout: JSON.parse(text).commands["scripts/loop/run-post-merge-actions.mjs"]["--help"].stdout.replace(
      "`gh pr diff --name-only`. Absent scoping bypasses\n                     onlyIfChanged actions (they run unscoped) with a warning.\n",
      "the file list of the PR. Absent scoping bypasses\n                     onlyIfChanged actions (they run unscoped) with a warning.\n                     The repository is GH_REPO, else the origin remote. In a\n                     fork checkout, set GH_REPO to the base repository.\n",
    ).replace("non-zero when any action", "non-zero when a settings file is broken or any action"),
  },
  // The help text changed on the base after the record: the raw guard runs the complete readiness list.
  "scripts/loop/pre-pr-ready-gate.mjs --help": {
    stdout: JSON.parse(text).commands["scripts/loop/pre-pr-ready-gate.mjs"]["--help"].stdout
      .replace("transition). Blocks\nunless", "transition). Runs the\nreadiness checks of ready-for-review.mjs in its order, so it also refuses a PR\nthat is not a draft, has a spike or title marker or (unless\ngates.draft.requireCi is false) has CI that is not green. Blocks\nunless")
      .replace("Draft gate evidence exists and the size budget does not block", "Every readiness check passes")
      .replace("Draft gate evidence missing/insufficient, or the size budget blocks", "A readiness check refuses, or a read failed")
      // The error output also names the optional keys of a refusal and of an invalid settings file.
      .replace('{ "ok": false, "error": "<reason>" }', '{ "ok": false, "error": "<reason>", "recovery"?: "...", "approvalHandoff"?: { ... },\n    "code"?: "...", "configError"?: { ... }, "hint"?: "..." }'),
  },
  // The record holds a `usage` field of the error line that the command does not print.
  ...Object.fromEntries(["submit", "status", "promote"].map((sub) => [`scripts/loop/steer-loop.mjs ${sub} --help`, {
    stdout: JSON.parse(text).commands["scripts/loop/steer-loop.mjs"][`${sub} --help`].stdout.replace('"error": "...", "usage": "..."', '"error": "...", "recovery"?: "...", "hint"?: "..."'),
  }])),
  // These help texts named a `usage` key that an argument error does not print.
  // manage-sub-issues also names the `recovery` key of a failed write.
  ...Object.fromEntries([
    ["resolve-tracker-local-spec", ["--help"], (help) => help],
    ["detect-linked-issue-pr", ["--help"], (help) => help],
    ["manage-sub-issues", ["--help", "list --help", "add --help", "reorder --help", "verify --help"],
      (help) => help.replace('gh/runtime failures:\n    { "ok": false, "error": "..." }', 'gh/runtime failures:\n    { "ok": false, "error": "...", "recovery"?: "..." }')],
  ].flatMap(([script, calls, runtime]) => calls.map((args) => [`scripts/github/${script}.mjs ${args}`, {
    stdout: runtime(JSON.parse(text).commands[`scripts/github/${script}.mjs`][args].stdout.replace(
      '{ "ok": false, "error": "...", "usage": "..." }',
      '{ "ok": false, "error": "...", "recovery"?: "...", "hint"?: "..." }',
    )),
  }]))),
};

// The help texts that differ from the record. The probe refuses a wrong output filter before it polls, so it lists exit 2.
// Withdraw writes the suppression marker before the removal and deletes it when nothing was withdrawn.
// A withdrawal failure of the request command names the next command in "recovery".
// The hand-back usage names the recovery of an unknown option.
// The exit-code lines of the view and handoff commands name each cause.
const SELECTOR = "Wrong --jq or --fields selector";
const selectorExit = (help) => help.replace("2  Invalid --jq filter", `2  ${SELECTOR}`);
const HELP_CHANGES = {
  "scripts/github/edit-pr.mjs": (help) => selectorExit(help).replace("1  Argument error or gh failure", "1  Argument error, unreadable body file, refused body (empty, `null` or a body guard), failed checklist render or gh failure"),
  "scripts/github/close-pr.mjs": selectorExit,
  "scripts/github/stage-reviewer-draft.mjs": (help) => selectorExit(help).replace("1   Error\n  2   Invalid --jq filter", `1   Argument error, unreadable or invalid review file, refused review text (bare issue/PR id or operator-owned line), gh failure, incomplete draft review answer or unreadable or unwritable local state file\n  2   ${SELECTOR}`),
  "scripts/github/tick-verified-checkboxes.mjs": (help) => selectorExit(help).replace("1  Argument error or gh failure", "1  Argument error, refused body write, temporary body file error or gh failure"),
  "scripts/github/view-pr.mjs": selectorExit,
  "scripts/github/view-issue.mjs": selectorExit,
  "scripts/github/list-issues.mjs": selectorExit,
  "scripts/github/create-label.mjs": selectorExit,
  "scripts/github/offer-human-handoff.mjs": (help) => selectorExit(help).replace("1  Argument error or gh failure", "1  Argument error, config load failure or gh failure"),
  // The record also names a `usage` key that an argument error does not print.
  "scripts/github/convert-to-draft.mjs": (help) => selectorExit(help).replace('"error": "...", "usage": "..."', '"error": "...", "recovery"?: "...", "hint"?: "..."'),
  "scripts/github/edit-comment.mjs": (help) => selectorExit(help).replace("1  Argument error or gh failure", "1  Argument error, unreadable body file, refused body (empty, `null`, issue/PR id or operator-owned line) or gh failure"),
  "scripts/github/restore-ready.mjs": (help) => selectorExit(help).replace("Argument error, gh failure, or", "Argument error, config load failure, gh or git failure, or"),
  "scripts/github/resolve-handoff-candidates.mjs": (help) => selectorExit(help).replace("1  Argument error", "1  Argument error, config load failure or a failed operation"),
  // The base added the supervised lane cap (#4883) and the board hand-back record (#4882).
  "scripts/loop/validate-coordinator-handback.mjs": (help) => help.replace("or {ok:false, error} for a usage error", "or {ok:false, error[, recovery on an unknown option or argument]} for a usage error")
    .replace("refuses as execution_required.", "refuses an otherwise accepted packet as execution_required (a routine packet below the default cap of 3 stays routine_boundary).")
    .replace("below 3 routine boundaries.", "below the cap: supervised.routineBoundaryCap of the work order, else 3 routine boundaries; while no order is verified, the refusal names the cap in those words.")
    .replace("packet=<path>`.\n", "packet=<path>`.\nEvery accepted packet is also recorded for `loop board` and the coordinator emitter (which reads its pr to join an issue and its pull request) as board-handback.json beside the current.json of its work order, unless that record is of a later emission; no gate, merge or claim reads it, and a failed write changes neither stdout nor the exit code.\n"),
  "scripts/loop/info.mjs": (help) => help.replace("(--jq/--silent only apply together with --json; the default text output is unaffected.)", "(A valid filter and --silent change only the --json output. A wrong --jq or --fields exits 2 with or without --json.)"),
  "scripts/github/probe-copilot-review.mjs": (help) => help.replace("\n  3  Comment trust", "\n  2  Invalid --jq filter\n  3  Comment trust"),
  // The request command also has the status for internal-only files (issue 4625).
  "scripts/github/request-copilot-review.mjs": (help) => help.replace('{ "ok": false, "error": "..." }', '{ "ok": false, "error": "...", "recovery"?: "..." }')
    .replace('|"suppressed_draft",', '|"suppressed_draft"|"suppressed_internal_only",')
    .replace("marked ready for review\n", "marked ready for review\n  suppressed_internal_only      Every changed file matches internalPathPatterns; no request is made. Run pre_approval_gate.\n                                --force-rerequest-review still requests\n")
    .replace("suppressed_draft. Without", "suppressed_draft/suppressed_internal_only. Without"),
  "scripts/github/withdraw-copilot-review-request.mjs": (help) => help.replace("On success\nthis also writes", "Before the\nremoval this writes")
    .replace("invalidates the marker.", "invalidates the marker. When the request is still\nthere afterwards, the marker is deleted. When it is not readable, the marker\nstays."),
  "scripts/loop/emit-coordinator-work-order.mjs": (help) => help.replace("A failure ignores --fields and --jq.", "A malformed or conflicting --fields/--jq selector exits 2 before the command runs. A failure ignores a well-formed selector.")
    .replace("usage on success output.", "usage (before the command runs, or on success output).")
    // The base supervises a lane that Claude Code hands to Pi (#4883).
    .replace("Codex emits {", "Supervision (MAIN-AGENT-PI-LANE-HANDOFF): an order that Claude Code emits with --harness pi holds supervised.routineBoundaryCap (1 when the newest order of the unit is supervised, else 3).\nOutside Claude Code a unit whose newest order is supervised refuses with supervised_lane before any write.\nCodex emits {")
    .replace("invalid_entry or pr_not_open for", "invalid_entry, pr_not_open or supervised_lane for"),
  "scripts/github/comment-issue.mjs": (help) => help.replace("ownership refusal or gh failure", "ownership refusal, config load failure of a grill results comment or gh failure"),
  // The tripwire also scans the bare Pi defaults file (issue 4626).
  "scripts/loop/check-adr-tripwire.mjs": (help) => help.replace(".pi/dev-loop/defaults.{yaml,yml,json}", ".pi/dev-loop/defaults{,.yaml,.yml,.json}"),
  // Both commands leave out the loop's own Gate evidence workflow runs.
  "scripts/github/probe-ci-status.mjs": (help) => help.replace("  --commit <full sha>.\n", `  --commit <full sha>. The loop's own "Gate evidence" run is left out of the\n  state and of failedRuns; runCount counts every run read.\n`),
  "scripts/github/rerun-failed-ci.mjs": (help) => help.replace("(it must belong to the head).\n", `(it must belong to the head).\nWithout --run-id the loop's own "Gate evidence" runs are left out.\n`),
};
// The exit code of a broken settings file (issue 4626).
for (const [script, before, after] of [
  ["github/post-gate-findings", "1  Argument error, gh failure", "1  Argument error, config load failure, gh failure"],
  ["github/close-gate-findings", "1  Argument error or gh failure", "1  Argument error, config load failure or gh failure"],
  ["github/upsert-checkpoint-verdict", "1  Argument error, gh failure", "1  Argument error, config load failure, gh failure"],
  ["loop/outer-loop", "1  Argument error, gh/git failure", "1  Argument error, config load failure, gh/git failure"],
  ["loop/judge-pass", "Fail closed (stale", "Fail closed (config load failure, stale"],
  ["loop/spec-context", "1  Argument error or resolution", "1  Argument error, config load failure or resolution"],
  ["refine/promote-plan", "1  Argument error, or fail-closed", "1  Argument error, config load failure, or fail-closed"],
  ["projects/reorder-queue-item", "a malformed .devloops / priorities key", "malformed .devloops (CONFIG_ERROR), a malformed priorities key"],
  ...["loop/ensure-worktree","loop/record-pre-pr-review", "loop/ui-review-drive", "loop/visual-grill-capture"]
    .map((name) => [name, "Output filtering:", "A broken settings file exits 1.\nOutput filtering:"]),
  ["loop/provision-worktree", "Output filtering:", "A broken settings file of the main checkout exits 1.\nOutput filtering:"],
  ["loop/resolve-validation", "use origin/HEAD.\n", "use origin/HEAD.\nA broken settings file exits 1.\n"],
  ["loop/ui-review-provision", "ready-url-in-use and dependency install stops) }\n", "ready-url-in-use, dependency install and broken settings stops) }\nA broken settings file exits 1.\n"],
  ["loop/usability-provision", "ready-url-in-use and dependency install stops)\n", "ready-url-in-use, dependency install and broken settings stops)\nA broken settings file exits 1.\n"],
]) HELP_CHANGES[`scripts/${script}.mjs`] = (help) => help.replace(before, after);
// This record also names a `usage` key that an argument error does not print.
HELP_CHANGES["scripts/github/resolve-tracker-local-spec.mjs"] = (help) => help
  .replace('"error": "...", "usage": "..."', '"error": "...", "recovery"?: "...", "hint"?: "..."')
  .replace("Output filtering:", "A broken settings file exits 1.\nOutput filtering:");
for (const name of Object.keys(HELP_CHANGES)) DIFFERENCES[`${name} --help`] = { stdout: "<help>\n" };
// A subcommand prints the same help text.
DIFFERENCES["scripts/loop/spec-context.mjs changed-paths --help"] = { stdout: "<help>\n" };
// The reorder command prints its help with no final newline.
for (const sub of ["", "by-priority ", "move-after 1 2 ", "move-to-top 1 ", "order 1 2 "]) DIFFERENCES[`scripts/projects/reorder-queue-item.mjs ${sub}--help`] = { stdout: "<help>" };
// The queue commands refuse a broken settings file with exit 2 (issue 4626). Their record holds the help with no final newline.
for (const command of ["archive-done-items", "list-parked-unrefined-items", "list-queue-items", "reconcile-queue", "remove-queue-item", "resolve-active-board-item"]) {
  HELP_CHANGES[`scripts/projects/${command}.mjs`] = (help) => help
    .replace(/^( {2}2 — .*)$/mu, "$1 / malformed .devloops (CONFIG_ERROR)")
    .replace("1 — usage or config error, including", "1 — usage error, including");
  DIFFERENCES[`scripts/projects/${command}.mjs --help`] = { stdout: "<help>" };
}

// The exit codes that differ from the record: the validators ignored a wrong option and now refuse it.
const CODES = {
  "scripts/docs/validate-changelog-completeness.mjs --no-such-option": 1,
  "scripts/docs/validate-decision-records.mjs --no-such-option": 1,
  "scripts/docs/validate-rule-ownership.mjs --no-such-option": 1,
  // The workflow linter ignored a wrong option and ran; it now refuses it.
  "scripts/github/lint-workflows.mjs --no-such-option": 1,
};

// The changed lines of a recorded help text. `loop startup` (issue 4625) describes the read-only form and writes the assignee after every refusal and the PR runner claim.
// The freshness guard help gained the --branch refusals on the base after the record.
// The grill detector help also names the "notice" output field.
const HELP_DIFFERENCES = {
  "scripts/loop/detect-refinement-grill-state.mjs": [
    ["\n\nOutput filtering:", "\n\nOutput \"notice\": names the missing \"comments-through:\" line of the latest results comment, else null.\nIt changes no state, reason or exit code.\n\nOutput filtering:"],
  ],
  "scripts/loop/pre-write-remote-freshness-guard.mjs": [
    ["or non-origin remote ref).", "or non-origin remote ref). --branch exits nonzero with remote_ahead, or with remote_branch_missing and a recovery when origin has no such branch."],
  ],
  "scripts/loop/resolve-dev-loop-startup.mjs": [
    // The base refuses an untriaged or P3 issue at startup (#4877, #4885).
    [
      "(open_design_spike), except with --ux-refine.",
      "(open_design_spike), except with --ux-refine.\n                 Without an open closing PR and without --ux-refine, the start needs an accepting triage verdict or a start confirmation of the operator: without one it refuses with priority_p3, triage_needed, triage_refused or triage_read_failed, each with a recovery, before any write (ARTIFACT-TRIAGE-START-ORDER). The offline phase-docs start warns on a failed read.",
    ],
    [
      "                 assign the current user (the only GitHub write of --claim itself; open targets only; it also writes the local run-context file), then start. The board claim",
      "                 start and assign the current user (the only GitHub write of --claim itself; open targets only; it also writes the local run-context file). The assignee is written last, after every refusal and the PR runner claim: a refused start writes none, and a failed write releases the runner claim. The board claim",
    ],
    [
      `  --no-reconcile Skip the board claim that runs before the bundle and the
                 best-effort board self-heal that normally runs after
                 the bundle is emitted. For read-only callers (e.g. the inspect
                 viewer's handoff-envelope preview): the self-heal is a write
                 path, and its in-flight gh fan-out keeps the process alive long
                 after the bundle is on stdout.`,
      `  --no-reconcile Read-only start, as is the inspection form (DEVLOOPS_OWNERSHIP_BYPASS=1),
                 when --claim is absent: it changes no file, no GitHub state and
                 no claim. It writes no lane heartbeat, runs no board claim and no
                 board self-heal and runs no git fetch (the retrospective check
                 reads the present remote refs). For read-only callers (e.g. the
                 inspect viewer's handoff-envelope preview). With --claim the
                 start is a normal one without the board claim and self-heal.`,
    ],
  ],
};
const currentHelp = (name, recorded) => (HELP_DIFFERENCES[name] ?? []).reduce((text, [before, after]) => {
  assert.ok(text.includes(before), `${name}: the record holds no such help lines`);
  return text.replace(before, () => after);
}, recorded);

// `<help>` in the record stands for the help text of the command. A difference is the stderr text, or the streams it changes.
function converted({ code, stdout, stderr }, difference, help) {
  const changed = typeof difference === "string" ? { stderr: difference } : difference ?? {};
  return {
    code,
    // A help text that ends a JSON string, before its own newline, is escaped as the rest of the string.
    stdout: (changed.stdout ?? stdout).replaceAll("<help>\\n\"", () => `${JSON.stringify(help).slice(1, -1)}\\n"`).replaceAll('"<help>"', () => JSON.stringify(help)).replaceAll("<help>", () => help),
    // A recorded "Unknown argument" that already names its recovery stays as it is.
    stderr: (changed.stderr ?? stderr.replace(/"error":"Unknown (?:flag|argument): ((?:[^"\\]|\\.)*)"(?!,"recovery")/u, (_match, flag) =>
      `"error":"Unknown argument: ${flag}","recovery":"Rerun without ${flag} and any value given with it; ${HELP}."`))
      // A help text inside a JSON error line is one JSON string.
      .replaceAll('"<help>"', () => JSON.stringify(help))
      .replaceAll("<help>", () => help),
  };
}

test("each converted command gives the recorded exit code and output in the process, through the runner", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const unconverted = JSON.parse(readFileSync(path.join(root, "test/fixtures/recorded/unconverted-commands.json"), "utf8"));
  const { commands } = JSON.parse(text);
  const names = Object.keys(commands).filter((name) => !unconverted.includes(name.replace(/^scripts\//u, "")));
  assert.ok(names.length >= 9, "converted commands");
  // The state of the recording: an empty repository with a default branch and no remote URL.
  const cwd = mkdtempSync(path.join(tmpdir(), "command-shells-"));
  const exitCode = process.exitCode;
  try {
    runGitFixture(cwd, ["init", "--quiet", "--initial-branch=main"]);
    runGitFixture(cwd, ["-c", "user.name=record", "-c", "user.email=record@example.invalid", "commit", "--quiet", "--allow-empty", "--message=empty"]);
    runGitFixture(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    runGitFixture(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
    const env = { PATH: "/usr/bin:/bin", HOME: cwd, NODE_ENV: "test" };
    for (const name of names) {
      const { runCli } = await import(path.join(root, name.replace(/\.mjs$/u, ".mts")));
      for (const [args, recorded] of Object.entries(commands[name])) {
        const output = { stdout: "", stderr: "" };
        const sink = (stream) => ({ write: (chunk) => { output[stream] += chunk; } });
        process.exitCode = 0;
        await runCli(args ? args.split(" ") : [], { cwd, env, stdout: sink("stdout"), stderr: sink("stderr") });
        // A command of CODE_ONLY has a recorded exit code and no recorded output.
        if (Object.hasOwn(CODE_ONLY, name)) {
          assert.equal(process.exitCode, CODES[`${name} ${args}`] ?? recorded.code, `${name} ${args}`);
          continue;
        }
        const recordedHelp = commands[name]["--help"].stdout.trimEnd();
        const help = currentHelp(name, HELP_CHANGES[name]?.(recordedHelp) ?? recordedHelp);
        const difference = DIFFERENCES[`${name} ${args}`] ?? (args === "--help" && Object.hasOwn(HELP_DIFFERENCES, name) ? { stdout: currentHelp(name, recorded.stdout) } : undefined);
        assert.deepEqual({ code: process.exitCode, ...output }, converted(recorded, difference, help), `${name} ${args}`);
      }
    }
  } finally {
    process.exitCode = exitCode ?? 0;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("an option outside brackets in the first synopsis form is required", () => {
  const help = "Usage: x.mjs --repo <owner/name> (--pr <n> | --issue <n>) --apply [--note <text> [--all]]\n       x.mjs --reopen\nOptions:";
  assert.deepEqual(requiredOptions(help), { repo: "<owner/name>", pr: "<n>", apply: null });
  assert.deepEqual(requiredOptions("Usage:\n  x.mjs\n    --repo <owner/name>\n\n--other <x>"), { repo: "<owner/name>" });
  // Nested groups.
  const nested = "Usage: x.mjs --pr <number> (((--message <text> | stdin) --disposition <fixed|deferred>) | --message-map <path>) [--resolve]";
  assert.deepEqual(requiredOptions(nested), { pr: "<number>", message: "<text>", disposition: "<fixed|deferred>" });
});

test("prose after or inside a synopsis names no required option", () => {
  const sync = `Usage: dev-loops queue sync-status --repo <owner/name> [--item <number>] [--pr <number>]
                                  (--to-column <name> | --logical-column <name>)
       --item wins when both targets are given; --pr is the fallback when
       --item is omitted, empty, or left as a bare flag by a dropped`;
  assert.deepEqual(requiredOptions(sync), { repo: "<owner/name>", "to-column": "<name>" });
  const fixer = "Usage: emit-fixer-work-order.mjs --harness <claude|pi|codex> --phase full (--act-list-file <path> --gate <draft_gate|pre_approval_gate> | --threads-file <path>) [--completion-only] (--completion-only source: --act-list-file, --threads-file or --ci-file)";
  assert.deepEqual(requiredOptions(fixer), { harness: "<claude|pi|codex>", phase: "full", "act-list-file": "<path>", gate: "<draft_gate|pre_approval_gate>" });
});

test("a dummy value passes the shape check of its placeholder", () => {
  const rows = [["head-sha", "<full SHA>", "0".repeat(40)], ["item", "<number|id|board-uri>", "1"], ["gate", "<gate>", "draft_gate"], ["phase", "full", "full"], ["repo", "<owner/name>", "o/r"], ["body", "<text>", "missing-body"], ["from", "<iso>", "2026-01-01T00:00:00Z"], ["reason", "superseded|replaced", "superseded"], ["artifact", "<path>", "/missing-artifact"]];
  for (const [name, placeholder, value] of rows) assert.equal(dummyValue(name, placeholder), value, name);
  const target = "Usage: x.mjs --target <pr|issue> <number> --kind <k>";
  assert.deepEqual(callsOf(target, []).at(-1), ["--target", "pr", "1"]);
});

test("=false is sent only with a required option and one usage form", () => {
  const options = [["repo", "string"], ["dry-run", "boolean"]];
  assert.deepEqual(callsOf("Usage: x.mjs [--repo <r>] [--dry-run]", options), [["--help"], ["--no-such-option"], ["--repo"]]);
  assert.deepEqual(callsOf("Usage: x.mjs --repo <owner/name> --pr <n> [--dry-run]", options).slice(3), [["--dry-run=false"], ["--pr", "1"], ["--repo", "o/r"]]);
  assert.ok(!callsOf("Usage:\n  x.mjs --issue <n>\n  x.mjs --pr <n>", options).some((args) => args.includes("--dry-run=false")));
  // Each usage form gives its own calls without a required option.
  for (const help of ["Usage:\n  x.mjs --issue <n> --apply\n  x.mjs --verify --pr <n>", "Usage: x.mjs --issue <n> --apply\n   or: x.mjs --verify --pr <n>", "Usage: x.mjs --issue <n> --apply\nProse about x.\nVerify (one mode only):\n  x.mjs --verify --pr <n>\n  --pr <n>  the pull request"]) {
    assert.deepEqual(callsOf(help, options).slice(2), [["--repo"], ["--apply"], ["--issue", "1"], ["--pr", "1"], ["--verify"]], help);
  }
});
