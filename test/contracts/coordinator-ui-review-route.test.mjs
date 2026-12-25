// A lane coordinator has no Skill tool, so its role template must name the CLI path of the ui_review route.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

import { decideAgentDispatch, decideBashGate } from "@dev-loops/core/claude/hook-decisions";
import { filterTemplateSections } from "../../scripts/github/_work-order-protocol.mjs";
import { roleTemplateBuilder } from "../../scripts/github/_role-template.mjs";
import "../../scripts/github/pull-work-order.mjs"; // registers the coordinator role

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

test("the coordinator template names the CLI path of the ui_review route for every harness (a)", () => {
  const built = roleTemplateBuilder("coordinator")().text;
  for (const harness of ["claude", "pi", "codex"]) {
    // No entry key: the paragraph must print outside the keyed entry:fresh section.
    const text = filterTemplateSections(built, [`harness:${harness}`]);
    for (const needle of ["loop startup --pr <n> --ui-review", "skills/ui-review/SKILL.md", "loop ui-review-converge", "one fresh `review` agent", "vision review", "This route has its own envelope", "cli/index.mjs loop build-envelope` on that command's startup output","`reviewBrief`", "`{ findings, acceptanceCriteria, checkedCriteria }`", "gate wait-for-units --artifact", "an absolute `--output-dir`", "`--out <drive-result>`, also an absolute path", "rerun the same join once with `--timeout 30`", "On Claude Code, at the bound without that notification, pause: do not rerun the join, do not run `loop ui-review-teardown` and do not hand back.","first run `loop ui-review-teardown` with the provision and drive result files and without `--confirm`","passed with the `--input` flag", "the `captures` list of the drive result", "When the lane worktree is `pr-<n>`, do not run this route"]) {
      assert.ok(text.includes(needle), `${harness}: ${needle}`);
    }
    assert.doesNotMatch(text, /loop-review-ui/, harness);
  }
});

test("the notification fallback names the ui_review vision reviewer and its --timeout 30 rerun", () => {
  const contract = read("skills/docs/gate-coordinator-fanout-contract.md");
  assert.match(contract, /The `ui_review` vision reviewer .*gets the same repeat, notification check and bound after a `timeout` of its join.*with `--timeout 30`/);
  assert.match(contract, /^- Claude Code interim notification: .*`--timeout 30` for the `ui_review` vision reviewer/m);
});

test("neither dev-loop agent definition grants the Skill tool (b)", () => {
  for (const file of ["agents/dev-loop.agent.md", ".claude/agents/dev-loop.md"]) {
    const tools = read(file).match(/^tools:(.*)$/m)?.[1];
    assert.ok(tools, `${file}: tools line`);
    assert.doesNotMatch(tools, /skill/i, file);
  }
});

test("the Bash gate allows the coordinator the ui_review startup and stage commands (c)", () => {
  const stages = ["provision", "drive", "diagnose", "report", "submit", "teardown", "converge"].map((stage) => `loop ui-review-${stage}`);
  for (const form of ["loop startup --pr 7 --ui-review", ...stages]) {
    const command = `dev-loops-run --repo-root /repo/tmp/worktrees/issue-7 cli/index.mjs ${form}`;
    const decision = decideBashGate({ command, agentType: "dev-loop", enforceCoordinator: true });
    assert.equal(decision.decision, "allow", `${command}: ${decision.reason}`);
  }
});

test("a dev-loop caller may dispatch review with a prose brief (d)", () => {
  const prompt = "Run skills/dev-loop/templates/ui-vision-review.md over the captured named-state bundle. The full-PR review mode does not apply.";
  const decision = decideAgentDispatch({ callerAgentType: "dev-loop", targetAgentType: "review", prompt });
  assert.equal(decision.decision, "allow", decision.reason);
});
