import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const setupPath = "skills/docs/copilot-loop-operations.md";

test("Codex coordinator dispatch names the bootstrap fields", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  const coordinator = main.slice(main.indexOf("## Codex coordinator dispatch"), main.indexOf("## Codex active joins"));
  for (const token of [/codexBootstrap/, /task_name/, /fork_turns/, /shasum/, /sha256/, /requiredReads/, /`laneCommits`|laneCommits/]) assert.match(coordinator, token);
  assert.match(await readRepo("agents/templates/coordinator.md"), /codexBootstrap/);
});

test("Codex runtime setup has one owner and reaches generic roles before scoped work", async () => {
  const operations = await readRepo(setupPath);
  const setup = operations.slice(operations.indexOf("## Codex runtime setup"));
  assert.match(setup, /<!-- rule: OPS-CODEX-RUNTIME-SETUP -->/);
  for (const required of [
    /OPS-NO-INLINE-INTERPRETER/,
    /git rev-parse --path-format=absolute --git-dir/,
    /git rev-parse --path-format=absolute --git-common-dir/,
    /git rev-parse --show-toplevel/,
    /git branch --show-current/,
    /sandbox_permissions: "require_escalated"/,
    // Secret-scan guard: the typed blockers and the scanner path.
    /`blocker: secret_scan_error`/,
    /`blocker: secret_scan_hit`/,
    /`scripts\/security\/scan-staged-diff\.mjs`/,
    /`node <absolute-verified-scanner-path>`/,
    /WORKTREE-SCRIPT-LAUNCHER-CWD.*worktree-guidance\.md#agent-shell-commands/,
    /CODEX_THREAD_ID/,
  ]) assert.match(setup, required);
  assert.doesNotMatch(setup, /`node scripts\/security\/scan-staged-diff\.mjs`/, "consumer cwd must not select the scanner");
  const registry = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  assert.ok(registry.requiredRules.some(({ id, enforcement }) => id === "OPS-CODEX-RUNTIME-SETUP" && enforcement === "doc"));
  for (const role of ["coordinator", "fixer", "developer", "docs", "quality", "refiner"]) {
    const body = await readRepo(`agents/templates/${role}.md`);
    assert.ok(body.includes("OPS-CODEX-RUNTIME-SETUP"), `${role} receives the canonical setup`);
    if (role !== "fixer") assert.doesNotMatch(body, /sandbox_permissions: "require_escalated"/, `${role} names rather than duplicates setup`);
  }
  const dispatch = await readRepo("skills/docs/main-agent-contract.md");
  const refiner = dispatch.slice(dispatch.indexOf("## Refiner dispatch"), dispatch.indexOf("## Generic Codex dispatch"));
  assert.match(refiner, /emit-worker-work-order\.mjs --role refiner/);
  assert.match(refiner, /`dispatchPayload`/);
});

test("Codex MAIN joins name the native collaboration calls", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  const codex = main.slice(main.indexOf("## Codex active joins"), main.indexOf("## Unit coordinator boundaries"));
  for (const token of ["`collaboration.wait_agent`", "`collaboration.list_agents`", "`--entry direct --input <startup-output path>`", "detect-agent-stall"]) {
    assert.ok(codex.includes(token), `expected ${token}`);
  }
  assert.match(await readRepo(setupPath), /main-agent-contract\.md#codex-active-joins/);
});

test("the initial Codex coordinator dispatch uses the fresh emitter on all public instruction surfaces", async () => {
  for (const file of ["skills/docs/main-agent-contract.md", "skills/dev-loop/SKILL.md"]) {
    const body = await readRepo(file);
    assert.match(body, /emit-coordinator-work-order\.mjs --entry fresh --harness codex`/, file);
    assert.match(body, /`dispatchPayload`/, file);
    assert.doesNotMatch(body, /gate resolve-role --conductor --harness codex/, file);
  }
});

test("Codex coordinators join every child and report forced hand-backs as interim", async () => {
  const contract = await readRepo("skills/docs/gate-coordinator-fanout-contract.md");
  const join = contract.split("<!-- rule: GATE-EXEC-HARNESS-JOIN -->")[1].split("<!-- rule:")[0];
  assert.match(join, /^- Codex: .*`collaboration\.wait_agent`.*`joinRef`/m);
  const template = await readRepo("agents/templates/coordinator.md");
  assert.match(template, /`GATE-EXEC-HARNESS-JOIN`/);
  assert.match(await readRepo("skills/docs/main-agent-contract.md"), /- Codex: .*#codex-active-joins/);
  assert.doesNotMatch(template, /On a Codex root/);
});
