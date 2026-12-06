import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FIXER_CONTRACTS } from "../../scripts/loop/emit-fixer-work-order.mjs";
import { JUDGE_CONTRACTS } from "../../scripts/loop/emit-judge-work-order.mjs";
import { buildGateRunbook } from "../../scripts/loop/gate-runbook.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const lines = (text) => text.split("\n").length;
const CORE = "skills/docs/gate-review-sub-loop-contract.md";
const GATE_DOC = /gate-review-sub-loop-contract\.md|gate-[a-z-]+-rules\.md/g;
// A gate-*-rules.md doc named by a fixer or judge file must be that actor's own.
const OWN_DOCS = {
  coordinator: ["gate-coordinator-rules.md", "gate-coordinator-fanout-rules.md"],
  judge: ["gate-judge-rules.md"],
  fixer: ["gate-fixer-rules.md"],
};

/** Parse the actor table of the core: actor name to line budget. */
function parseBudgets(core) {
  const budgets = {};
  for (const row of core.split("\n").filter((line) => /^\| (gate coordinator|judge|fixer) \|/.test(line))) {
    const cells = row.split("|").map((cell) => cell.trim());
    budgets[cells[1]] = /^\d+$/.test(cells.at(-2)) ? Number(cells.at(-2)) : NaN;
  }
  return budgets;
}

test("every top-level skills/docs markdown file has at most 600 lines", () => {
  for (const name of readdirSync(path.join(root, "skills/docs")).filter((n) => n.endsWith(".md"))) {
    const count = lines(read(`skills/docs/${name}`));
    assert.ok(count <= 600, `skills/docs/${name} has ${count} lines, over the 600 line limit`);
  }
});

test("each gate actor read set stays within its line budget", () => {
  const budgets = parseBudgets(read(CORE));
  const runbook = buildGateRunbook();
  assert.equal(runbook.ok, true);
  const counts = {
    "gate coordinator": lines(read("agents/gate-coordinator.agent.md")) + lines(runbook.runbook),
    judge: JUDGE_CONTRACTS.reduce((sum, rel) => sum + lines(read(rel)), 0),
    fixer: FIXER_CONTRACTS.reduce((sum, rel) => sum + lines(read(rel)), 0),
  };
  for (const [actor, count] of Object.entries(counts)) {
    assert.ok(Number.isInteger(budgets[actor]), `no numeric line budget for ${actor} in the actor table`);
    assert.ok(count <= budgets[actor], `${actor} read set has ${count} lines, over its budget of ${budgets[actor]}`);
  }
});

test("the budget parser yields NaN for a malformed budget cell", () => {
  assert.ok(Number.isNaN(parseBudgets("| judge | a | b | many |\n").judge));
});

test("each gate actor names only the core and its own gate docs", () => {
  const sources = {
    coordinator: { agent: "agents/gate-coordinator.agent.md", contracts: [] },
    judge: { agent: "agents/judge.agent.md", contracts: JUDGE_CONTRACTS },
    fixer: { agent: "agents/fixer.agent.md", contracts: FIXER_CONTRACTS },
  };
  for (const [actor, { agent, contracts }] of Object.entries(sources)) {
    const allowed = new Set(["gate-review-sub-loop-contract.md", ...OWN_DOCS[actor]]);
    const named = [...contracts.join("\n").matchAll(GATE_DOC), ...read(agent).matchAll(GATE_DOC)];
    for (const [doc] of named) {
      assert.ok(allowed.has(doc), `${actor} names ${doc}, which is not the core or a ${actor} doc`);
    }
  }
});
