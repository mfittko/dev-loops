// Prose guards for GATE-EXEC-HARNESS-JOIN and the Claude Code gate-unit join command.
import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const GATE_DOC = "skills/docs/gate-coordinator-fanout-contract.md";
// The parent-edge rule keeps the Pi, Codex and in-flight report text; the gate coordinator's wave join is its own rule.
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
  assert.match(await rule(), /Pi: .*`async: false`.*`runs\.all`.*`subagent_wait\(\{ all: true, stopOnAttention: false \}\)`.*repeats.*still runs/);
});

test("the parent-edge rule joins the --review judge with a foreground wait and holds no in-round wave step", async () => {
  const text = await rule();
  assert.match(text, /`--review` route the dev-loop coordinator joins the Phase 3\.5 judge it dispatches with a foreground `gate wait-for-units --judge-plan <path>`/);
  assert.doesNotMatch(text, /three consecutive `timeout` outcomes|dead unit|Blocked unit|`consolidate-fanin`/);
  assert.equal((await readRepo(GATE_DOC)).split("rule: GATE-EXEC-WAVE-JOIN").length - 1, 1);
});

test("the wave-join rule names the command, its outcomes and the stall stop", async () => {
  const text = await waveRule();
  assert.match(text, /gate wait-for-units --emit-plan <path> \[--unit <scope>\]\.\.\.`/);
  assert.match(text, /--judge-plan/);
  assert.match(text, /`all_done`/);
  assert.match(text, /three consecutive `timeout` outcomes with the same `missing` scopes.*`units_stalled`/);
  assert.match(text, /`round_retired`/);
});

test("the wave-join rule handles a notification in five ordered steps", async () => {
  const text = await waveRule();
  assert.match(text, /1\. It reads the command's typed outcome first\. On `all_done`.*no-op/);
  assert.match(text, /2\. On `timeout`.*does not reset the consecutive-`timeout` count/);
  assert.match(text, /3\. A notification that reports a failed unit triggers `GATE-EXEC-DISPATCH-RETRY-BACKOFF`.*"has not reported yet" is never trusted over the command/);
  assert.match(text, /4\. A coordinator that is awake at a turn start with no call in flight runs the command before any other action/);
  assert.match(text, /5\. The coordinator never ends its turn with the command running in the background/);
});

test("the wave-join rule forbids every non-command wait by purpose", async () => {
  const text = await waveRule();
  for (const form of ["`until`, `while` or `for` poll loop", "`sleep`", "`read -t`", "`ls ... | wc -l`", "`run_in_background` wait", "`Monitor`", "A loop rewritten to a different test form is the same breach"]) {
    assert.ok(text.includes(form), `expected ${form}`);
  }
});

test("the gate coordinator hands back once, after the join", async () => {
  assert.match(await waveRule(), /hands back its round result once.*never hands back an interim completion while a dispatched unit is pending/s);
  for (const file of ["agents/templates/gate-coordinator.md"]) {
    assert.match(await readRepo(file), /Return the typed round result that `GATE-EXEC-GATE-COORDINATOR` lists once, after step 14 or at a stop condition\. Never hand back an interim result while a dispatched unit is pending, except the forced hand-back that `GATE-EXEC-WAVE-JOIN` allows\. Reviewer and judge outputs stay in your context\./);
  }
});

test("the gate coordinator names the command on Claude Code and does not require Pi joins", async () => {
  for (const file of ["agents/templates/gate-coordinator.md"]) {
    const text = await readRepo(file);
    assert.match(text, /gate wait-for-units/);
    assert.match(text, /`dev-loops-run --repo-root "\$W" cli\/index\.mjs gate wait-for-units --emit-plan "\$G\/\$GATE-\$H\.emit-plan\.json" --unit <scope> --timeout 540`/);
    assert.match(text, /in the foreground, with an explicit `--timeout`/);
    assert.doesNotMatch(text, /subagent_wait/);
  }
});

test("the Pi wave surfaces send a workflow file and name no removed tool", async () => {
  for (const file of ["skills/dev-loop/SKILL.md", GATE_DOC]) {
    const text = await readRepo(file);
    assert.match(text, /subagent_workflow\(\{ file/);
    assert.doesNotMatch(text, /bg_wait|subagent_supervisor|workflowScriptPath/);
  }
});

test("the join surfaces name the command and the notification join", async () => {
  assert.match(await readRepo("agents/templates/coordinator.md"), /Claude Code gate coordinator and docs worker: their completion notification is the join signal and is never dismissed as a repeat/);
  assert.match(await readRepo("agents/templates/coordinator.md"), /Claude Code developer or quality worker: join through its hand-back file in the same turn, as a fixer \(`COORDINATOR-SINGLE-CHILD-JOIN`\)\./);
  assert.match(await rule(), /joins the gate coordinator and a docs worker through their completion notification.*The fixer, developer and quality children join under `COORDINATOR-SINGLE-CHILD-JOIN` below, never through the completion notification, except after a `timeout` under `COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK`/);
  assert.match(await readRepo("skills/docs/anti-patterns.md"), /completion notification of a gate coordinator or of a docs worker.*third consecutive `timeout` of a full-phase fixer, developer or quality worker join/);
  assert.match(await readRepo("agents/templates/coordinator.md"), /Claude Code judge on the `--review` route: a foreground `gate wait-for-units --judge-plan <path>`/);
  assert.match(await readRepo("skills/docs/main-agent-contract.md"), /gate coordinator's completion notification is the join signal for its round and is never dismissed as a repeat/);
  assert.match(await readRepo("skills/docs/anti-patterns.md"), /on Claude Code, one foreground `[^`]*gate wait-for-units` call per wave/);
  assert.match(await readRepo(GATE_DOC), /completion is detected under Claude Code by `[^`]*gate wait-for-units`/);
  assert.match(await readRepo("skills/docs/gate-review-sub-loop-contract.md"), /`gate wait-for-units` runs from the lane's linked worktree like the other gate steps/);
});
