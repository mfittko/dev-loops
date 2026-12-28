// One SubagentHandback per run, plain-text pauses, orchestrator read path.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectContractMarkdownFiles, findEmbeddedRuleBodies } from "../../scripts/docs/validate-rule-ownership.mts";
import { assert, fromRepoRoot, readRepo, test } from "../imported-assets-helpers.mjs";

const MAIN = "skills/docs/main-agent-contract.md";
const ONE = "COORDINATOR-HANDBACK-ONE-REPORT";
const READ = "MAIN-AGENT-COORDINATOR-REPORT-READ";

async function rule(id) {
  const content = await readRepo(MAIN);
  assert.equal(content.split(`<!-- rule: ${id} -->`).length - 1, 1, `${id} defined once`);
  const start = content.indexOf(`<!-- rule: ${id} -->`);
  const ends = ["\n<!-- rule:", "\n## "].map((m) => content.indexOf(m, start + 1)).filter((i) => i !== -1);
  return content.slice(start, ends.length ? Math.min(...ends) : undefined);
}

test("COORDINATOR-HANDBACK-ONE-REPORT names the hand-back call and the worker listing", async () => {
  const text = await rule(ONE);
  for (const token of ["`SubagentHandback`", "`ListAgents`", "`gate wait-for-units`", "`--judge-plan`", "`COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK`"]) {
    assert.ok(text.includes(token), `rule names ${token}`);
  }
});

test("GATE-EXEC-HARNESS-JOIN names the in-flight report fields and cites the read rule", async () => {
  const content = await readRepo("skills/docs/gate-coordinator-fanout-contract.md");
  const start = content.indexOf("<!-- rule: GATE-EXEC-HARNESS-JOIN -->");
  const text = content.slice(start, content.indexOf("**Re-run rule:**", start));
  for (const token of ["`joinRef`", `\`${ONE}\``, `\`${READ}\``, "`--emit-plan`", "`--judge-plan`"]) {
    assert.ok(text.includes(token), `harness-join names ${token}`);
  }
  assert.ok(!/last assistant message/.test(text), "the read rule is cited, not restated");
});

test("the read rule keeps Claude Code bullets Claude-specific and neutral bullets harness-neutral", async () => {
  const lines = (await rule(READ)).split("\n");
  const neutral = lines.filter((l) => l.startsWith("- Every harness:"));
  assert.ok(neutral.length > 0 && lines.some((l) => l.startsWith("- Claude Code:")));
  for (const l of neutral) assert.ok(!/output file|SubagentHandback|Claude Code only/.test(l), l);
});

test("the coordinator templates cite the hand-back rule and embed no rule body", async () => {
  const agent = await readRepo("agents/templates/coordinator.md");
  assert.ok(agent.includes(ONE));
  assert.match(await readRepo("agents/templates/gate-coordinator.md"), /`GATE-EXEC-WAVE-JOIN`/);
  const mainAbs = fileURLToPath(fromRepoRoot(MAIN));
  const sources = (await collectContractMarkdownFiles())
    .filter((file) => path.resolve(file) === mainAbs)
    .map((file) => ({ file, content: fs.readFileSync(file, "utf8") }));
  assert.equal(sources.length, 1);
  assert.deepEqual(findEmbeddedRuleBodies(agent, sources).map((def) => def.id), []);
});

test("required-rules lists both rules", async () => {
  const { requiredRules: rules } = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  for (const id of [ONE, READ]) assert.ok(rules.some((r) => r.id === id), `${id} listed`);
});

test("the Claude mirror of the main-agent contract carries both rules", async () => {
  const mirror = await readRepo(".claude/skills/docs/main-agent-contract.md");
  for (const id of [ONE, READ]) assert.ok(mirror.includes(`<!-- rule: ${id} -->`), `${id} in .claude mirror`);
});
