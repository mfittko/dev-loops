import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FIXER_CONTRACTS } from "../../scripts/loop/emit-fixer-work-order.mjs";
import { JUDGE_CONTRACTS } from "../../scripts/loop/emit-judge-work-order.mjs";
import { buildSourceTemplate } from "../../scripts/github/_role-template.mjs";
import { GATE_DOCS } from "../../scripts/loop/gate-runbook.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
// A final newline ends the last line; it does not start another.
const lines = (t) => t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
const CORE = "skills/docs/gate-review-sub-loop-contract.md";
const TABLE_HEADER = "| Actor | Actor docs | Read-set source | Line budget |";
// A gate doc named by a fixer or judge file must be the core or that actor's own.
const OWN_DOCS = {
  coordinator: ["gate-coordinator-contract.md", "gate-coordinator-fanout-contract.md"],
  judge: ["gate-judge-contract.md"],
  fixer: ["gate-fixer-contract.md"],
};

/** Parse the actor table of the core: actor name to line budget. Reads the rows under the header up to the first non-table line. */
function parseBudgets(core) {
  const rows = core.split("\n");
  const start = rows.indexOf(TABLE_HEADER);
  assert.ok(start >= 0, `the core has no actor table header: ${TABLE_HEADER}`);
  const budgets = {};
  for (const row of rows.slice(start + 2)) {
    if (!row.startsWith("|")) break;
    const cells = row.replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    assert.equal(cells.length, 4, `actor table row has ${cells.length} cells, not 4: ${row}`);
    assert.ok(!(cells[0] in budgets), `actor table lists ${cells[0]} twice`);
    budgets[cells[0]] = /^\d+$/.test(cells[3]) ? Number(cells[3]) : NaN;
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
  const template = buildSourceTemplate("gate-coordinator");
  assert.equal(template.ok, true);
  const counts = {
    "gate coordinator": lines(read("agents/gate-coordinator.agent.md")) + lines(template.text),
    judge: JUDGE_CONTRACTS.reduce((sum, rel) => sum + lines(read(rel)), 0),
    fixer: FIXER_CONTRACTS.reduce((sum, rel) => sum + lines(read(rel)), 0),
  };
  for (const [actor, count] of Object.entries(counts)) {
    assert.ok(Number.isInteger(budgets[actor]), `no numeric line budget for ${actor} in the actor table`);
    assert.ok(count <= budgets[actor], `${actor} read set has ${count} lines, over its budget of ${budgets[actor]}`);
  }
});

test("the budget parser yields NaN for a malformed budget cell and rejects a duplicate actor or a wrong cell count", () => {
  const table = (...rows) => `${TABLE_HEADER}\n| --- | --- | --- | --- |\n${rows.join("\n")}\n\n| judge | a | b | 9 |\n`;
  assert.ok(Number.isNaN(parseBudgets(table("| judge | a | b | many |")).judge));
  assert.equal(parseBudgets(table("| judge | a | b | 5 |")).judge, 5);
  assert.throws(() => parseBudgets(table("| judge | a | b | 1 |", "| judge | a | b | 2 |")), /twice/);
  assert.throws(() => parseBudgets(table("| judge | a | 1 |")), /not 4/);
});

test("each gate actor names only the core and its own gate docs", () => {
  const sources = {
    coordinator: { agent: "agents/gate-coordinator.agent.md", contracts: [] },
    judge: { agent: "agents/judge.agent.md", contracts: JUDGE_CONTRACTS },
    fixer: { agent: "agents/fixer.agent.md", contracts: FIXER_CONTRACTS },
  };
  for (const [actor, { agent, contracts }] of Object.entries(sources)) {
    const allowed = new Set([GATE_DOCS[0], ...OWN_DOCS[actor]]);
    const text = `${contracts.join("\n")}\n${read(agent)}`;
    for (const doc of GATE_DOCS.filter((name) => text.includes(name))) {
      assert.ok(allowed.has(doc), `${actor} names ${doc}, which is not the core or a ${actor} doc`);
    }
  }
});
