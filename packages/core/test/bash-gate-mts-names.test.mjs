// The Bash guard gives the same decision for a script named `x.mjs` and `x.mts`.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { decideBashGate } from "../src/claude/hook-decisions.mjs";
import { decideBashGateDeny } from "../src/loop/bash-gate-decisions.mjs";
import { commandNamesMergeScript, readScriptNames, waitUntilProbeCommands } from "../src/loop/bash-command-classify.mjs";

const PULL = "dev-loops-run scripts/github/pull-work-order.mjs";
// The one exception to AC3 of issue 4621: the recorder's `permissions.ask` rule matches only `cli/index.mjs`.
const RECORDER = "dev-loops-run cli/index.mjs decision record --pr 5";
const COMMANDS = [
  "dev-loops-run scripts/github/merge-pr.mjs --repo mfittko/dev-loops --pr 5 --human-approved-by u",
  "nohup node scripts/github/probe-copilot-review.mjs --pr 5 > /tmp/x.log 2>&1 &",
  "node scripts/github/wait-pr-checks.mjs --pr 5 &",
  "timeout 30 dev-loops-run scripts/github/view-pr.mjs --pr 5",
  "dev-loops-run scripts/github/view-pr.mjs --pr 5 --json comments",
  "dev-loops-run scripts/run-bun-test.mjs test/github/merge-pr.test.mjs",
  RECORDER,
  "dev-loops-run --repo-root /tmp/x cli/index.mjs decision record --pr 5",
  "node scripts/github/record-operator-decision.mjs --pr 5",
  "dev-loops-run cli/index.mjs loop wait-until --timeout 5 -- test -s f",
  "dev-loops-run cli/index.mjs gate resolve-validation",
  "node scripts/loop/write-gate-findings-log.mjs --pr 5 && gh pr merge 5",
  "./scripts/verify.mjs",
  `${PULL} j1-0123abcd`,
  `${PULL} f1-0123abcd`,
  `${PULL} d1-0123abcd`,
  `${PULL} --role judge j1-0123abcd`,
  `${PULL} --role fixer`,
  `cd /tmp && ${PULL} d1-0123abcd`,
  "dev-loops-run scripts/loop/check-judge-decision.mjs --file tmp/gate-judge/a.json",
];
const mts = (command) => command.replaceAll(".mjs", ".mts");

test("the main agent runs the recorder as .mjs only", () => {
  const facts = { repoSlug: "mfittko/dev-loops", managedRepoSlug: "mfittko/dev-loops", inManagedContext: true, enforceCoordinator: true };
  const shared = (command) => decideBashGateDeny({ ...facts, command, role: null, humanMergeOnly: false, shellWrites: [], readyGate: null });
  assert.equal(shared(RECORDER), null);
  assert.equal(decideBashGate({ ...facts, command: RECORDER, agentType: null }).decision, "allow");
  const refused = [
    mts(RECORDER),
    RECORDER.replace(".mjs", '.m"ts"'),
    RECORDER.replace(".mjs", ".\\mts"),
    mts(RECORDER).replace("dev-loops-run", "node"),
    mts(RECORDER).replace("dev-loops-run", "dev-loops-run --repo-root /tmp/x"),
  ];
  for (const command of refused) {
    assert.equal(shared(command)?.ruleId, "OPERATOR-DECISION-RECORDER", command);
    assert.match(shared(command).reason, /dev-loops-run cli\/index\.mjs decision record/);
    assert.equal(decideBashGate({ ...facts, command, agentType: null }).decision, "deny", command);
  }
});

test("decideBashGate and decideBashGateDeny decide every guard command alike under both extensions", () => {
  const seen = new Set();
  const facts = { repoSlug: "mfittko/dev-loops", managedRepoSlug: "mfittko/dev-loops", inManagedContext: true, enforceCoordinator: true };
  for (const agentType of [null, "developer", "fixer", "judge", "dev-loop"]) {
    for (const command of COMMANDS) {
      if (agentType === null && command === RECORDER) continue; // the exception above
      const label = `${agentType}: ${command}`;
      const gate = (c) => decideBashGate({ ...facts, command: c, agentType }).decision;
      const shared = (c) => decideBashGateDeny({ ...facts, command: c, role: agentType, humanMergeOnly: false, shellWrites: [], readyGate: null })?.ruleId ?? "none";
      assert.equal(gate(mts(command)), gate(command), label);
      assert.equal(shared(mts(command)), shared(command), label);
      seen.add(gate(command));
    }
  }
  assert.deepEqual([...seen].sort(), ["allow", "deny"]);
});

test("quoted and escaped extension spellings decide alike under both extensions", () => {
  const seen = new Set();
  const facts = { repoSlug: "mfittko/dev-loops", managedRepoSlug: "mfittko/dev-loops", inManagedContext: true, enforceCoordinator: true };
  const commands = [
    "node scripts/github/record-operator-decision.mjs --pr 5",
    "dev-loops-run scripts/loop/wait-until.mjs --timeout 5 -- gh pr merge 5",
    `${PULL} d1-0123abcd`,
  ];
  for (const [mjsExt, mtsExt] of [['.m"js"', '.m"ts"'], [".\\mjs", ".\\mts"]]) {
    for (const agentType of [null, "developer", "fixer", "judge", "dev-loop"]) {
      for (const command of commands) {
        const [a, b] = [command.replace(".mjs", mjsExt), command.replace(".mjs", mtsExt)];
        const label = `${agentType}: ${b}`;
        const gate = (c) => decideBashGate({ ...facts, command: c, agentType }).decision;
        const shared = (c) => decideBashGateDeny({ ...facts, command: c, role: agentType, humanMergeOnly: false, shellWrites: [], readyGate: null })?.ruleId ?? "none";
        assert.equal(gate(b), gate(a), label);
        assert.equal(shared(b), shared(a), label);
        seen.add(shared(b));
      }
    }
  }
  assert.ok(seen.has("OPERATOR-DECISION-RECORDER"), [...seen].join());
});

test("the classifiers the hook calls read a normalized .mts name as .mjs", () => {
  for (const command of [...COMMANDS, "node scripts/loop/wait-until.mjs -- gh pr merge 5", "bun test/github/merge-pr.test.mjs"]) {
    assert.equal(commandNamesMergeScript(readScriptNames(mts(command))), commandNamesMergeScript(command), command);
    assert.deepEqual(waitUntilProbeCommands(readScriptNames(mts(command))), waitUntilProbeCommands(command), command);
  }
});

test("readScriptNames rewrites only a .mts extension and keeps its case", () => {
  assert.equal(readScriptNames('node "a.mts" b.mts/. C.MTS'), 'node "a.mjs" b.mjs/. C.MJS');
  for (const [split, read] of [['a.m"ts"', 'a.m"js"'], ["a.\\mts", "a.\\mjs"], ["a.'m't's'", "a.'m'j's'"], ['a.m$"ts"', 'a.m$"js"'], ["a.m\\\nt\\\ns", "a.m\\\nj\\\ns"]]) {
    assert.equal(readScriptNames(split), read);
  }
  for (const kept of ["a.mtsx", "a.mts.bak", "a.mts-old", "mts", "a.cts", 'a.m"t"x', "a.m ts"]) assert.equal(readScriptNames(kept), kept);
  assert.equal(readScriptNames(undefined), undefined);
});
