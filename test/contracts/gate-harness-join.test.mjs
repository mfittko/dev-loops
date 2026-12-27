// Contract guards for GATE-EXEC-HARNESS-JOIN and the Claude Code gate-unit join command.
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const GATE_DOC = "skills/docs/gate-coordinator-fanout-contract.md";

// A rule block runs from its marker to the next rule marker, so a token in another block cannot satisfy it.
const block = async (id) => {
  const content = await readRepo(GATE_DOC);
  const start = content.indexOf(`<!-- rule: ${id} -->`);
  assert.ok(start !== -1, "expected the rule marker");
  const end = content.indexOf("<!-- rule: ", start + 1);
  return content.slice(start, end === -1 ? content.length : end);
};
const rule = () => block("GATE-EXEC-HARNESS-JOIN");
const waveRule = () => block("GATE-EXEC-WAVE-JOIN");

test("the join rule is defined once and keeps the Pi blocking join", async () => {
  assert.equal((await readRepo(GATE_DOC)).split("rule: GATE-EXEC-HARNESS-JOIN").length - 1, 1);
  assert.match(await rule(), /Pi: .*`async: false`.*`runs\.all`.*`subagent_wait\(\{ all: true, stopOnAttention: false \}\)`/);
});

test("the parent-edge rule joins the --review judge with a foreground wait and holds no in-round wave step", async () => {
  const text = await rule();
  assert.match(text, /`gate wait-for-units --judge-plan <path>`/);
  assert.doesNotMatch(text, /`consolidate-fanin`/);
  assert.equal((await readRepo(GATE_DOC)).split("rule: GATE-EXEC-WAVE-JOIN").length - 1, 1);
});

test("the wave-join rule names the command, its outcomes and the stall stop", async () => {
  const text = await waveRule();
  assert.match(text, /gate wait-for-units --emit-plan <path> \[--unit <scope>\]\.\.\.`/);
  for (const token of ["--judge-plan", "`all_done`", "`timeout`", "`units_stalled`", "`round_retired`", "`GATE-EXEC-DISPATCH-RETRY-BACKOFF`"]) {
    assert.ok(text.includes(token), `expected ${token}`);
  }
});

test("the wave-join rule forbids every non-command wait by form", async () => {
  const text = await waveRule();
  for (const form of ["`until`, `while` or `for` poll loop", "`sleep`", "`read -t`", "`ls ... | wc -l`", "`run_in_background` wait", "`Monitor`"]) {
    assert.ok(text.includes(form), `expected ${form}`);
  }
});

test("the gate coordinator names the command on Claude Code and does not require Pi joins", async () => {
  const text = await readRepo("agents/templates/gate-coordinator.md");
  assert.match(text, /`dev-loops-run --repo-root "\$W" cli\/index\.mjs gate wait-for-units --emit-plan "\$G\/\$GATE-\$H\.emit-plan\.json" --unit <scope> --timeout 540`/);
  assert.match(text, /`GATE-EXEC-WAVE-JOIN`/);
  assert.doesNotMatch(text, /subagent_wait/);
});

test("the Pi wave surfaces send a workflow file and name no removed tool", async () => {
  for (const file of ["skills/dev-loop/SKILL.md", GATE_DOC]) {
    const text = await readRepo(file);
    assert.match(text, /subagent_workflow\(\{ file/);
    assert.doesNotMatch(text, /bg_wait|subagent_supervisor|workflowScriptPath/);
  }
});

test("the join surfaces name the join command and the owning rules", async () => {
  const coordinator = await readRepo("agents/templates/coordinator.md");
  assert.match(coordinator, /`COORDINATOR-SINGLE-CHILD-JOIN`/);
  assert.match(coordinator, /`gate wait-for-units --judge-plan <path>`/);
  assert.match(await rule(), /`COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK`/);
  assert.match(await readRepo("skills/docs/anti-patterns.md"), /`[^`]*gate wait-for-units` call per wave/);
  assert.match(await readRepo(GATE_DOC), /`[^`]*gate wait-for-units`/);
  assert.match(await readRepo("skills/docs/gate-review-sub-loop-contract.md"), /`gate wait-for-units`/);
});
