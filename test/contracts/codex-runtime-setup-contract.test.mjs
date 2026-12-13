import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const setupPath = "skills/docs/copilot-loop-operations.md";
const setupLink = "../skills/docs/copilot-loop-operations.md#codex-runtime-setup";

test("Codex coordinator learns verified role and runtime setup after the unchanged pull pointer", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  const coordinator = main.slice(main.indexOf("## Codex coordinator dispatch"), main.indexOf("## Codex active joins"));
  for (const text of [/codexBootstrap/, /task_name/, /fork_turns/, /unchanged/, /shasum/, /sha256/, /requiredReads/, /actual.*cwd/, /stop/, /no cwd/]) assert.match(coordinator, text);
  assert.match(coordinator, /handoff `nextAction` subject to the direct-handoff progress check.*confirms `laneCommits` for the verified branch.*pre-PR review `nextAction` within the pinned authority/s);
  assert.match(await readRepo("agents/templates/coordinator.md"), /codexBootstrap/);
});

test("Codex runtime setup has one owner and reaches generic roles before scoped work", async () => {
  const operations = await readRepo(setupPath);
  const setup = operations.slice(operations.indexOf("## Codex runtime setup"));
  assert.match(setup, /<!-- rule: OPS-CODEX-RUNTIME-SETUP -->/);
  for (const required of [
    /OPS-NO-INLINE-INTERPRETER/,
    /temporary artifacts.*absolute paths/,
    /git rev-parse --path-format=absolute --git-dir/,
    /git rev-parse --path-format=absolute --git-common-dir/,
    /git rev-parse --show-toplevel/,
    /git branch --show-current/,
    /sandbox_permissions: "require_escalated"/,
    /justification.*up front/,
    /subject to.*approval review/,
    /staging, staged secret scan and commit as three separate tool invocations/,
    /failed stage permits no scan or commit/,
    /scanner error stops the actor and hands back `blocker: secret_scan_error` with the scanner.s error text.* Each scanner hit is a candidate/,
    /typed hand-back `blocker: secret_scan_hit` that names file, line/,
    /never retried through another agent/,
    /Resolve the scanner from the verified selected source\/install toolchain/,
    /for fixers, the emitting root/,
    /verify `scripts\/security\/scan-staged-diff\.mjs` there/,
    /`node <absolute-verified-scanner-path>` with the authorized mutation worktree as explicit cwd/,
    /WORKTREE-SCRIPT-LAUNCHER-CWD.*worktree-guidance\.md#agent-shell-commands/,
    /ordinary command-input error or executed failing test is not automatically a permission\/classifier denial/i,
    /no subsequent read, verification or alternate-command attempt/,
    /actual collaboration parent\/child task identities.*CODEX_THREAD_ID/,
    /no native Claude role or Claude hook grant/,
    /never broadens.*branch, paths or phase/,
  ]) assert.match(setup, required);
  assert.doesNotMatch(setup, /`node scripts\/security\/scan-staged-diff\.mjs`/, "consumer cwd must not select the scanner");
  const registry = JSON.parse(await readRepo("skills/docs/required-rules.json"));
  assert.ok(registry.requiredRules.some(({ id, enforcement }) => id === "OPS-CODEX-RUNTIME-SETUP" && enforcement === "doc"));
  for (const role of ["refiner"]) {
    const body = await readRepo(`agents/${role}.agent.md`);
    assert.ok(body.includes(setupLink), `${role} receives the canonical setup`);
    assert.doesNotMatch(body, /sandbox_permissions: "require_escalated"/, `${role} links rather than duplicates setup`);
  }
  // Pointer-dispatched roles get setup from their bound template.
  for (const role of ["coordinator", "fixer", "developer", "docs", "quality"]) {
    const body = await readRepo(`agents/templates/${role}.md`);
    assert.ok(body.includes("OPS-CODEX-RUNTIME-SETUP"), `${role} receives the canonical setup`);
    if (role !== "fixer") assert.doesNotMatch(body, /sandbox_permissions: "require_escalated"/, `${role} names rather than duplicates setup`);
  }
  const dispatch = await readRepo("skills/docs/main-agent-contract.md");
  const generic = dispatch.slice(dispatch.indexOf("## Generic Codex dispatch"), dispatch.indexOf("## Codex fixer dispatch"));
  assert.match(generic, /does not automatically load.*role/);
  assert.match(generic, /verified absolute.*role.*setup/);
  assert.match(generic, /artifact-only refiners/);
  assert.match(generic, /initial startup\/envelope.*pull-first/);
  assert.match(generic, /before.*artifact.*Git write/);
});

test("Codex MAIN supervises native joins and reports blockers without claiming upstream wake repair", async () => {
  const main = await readRepo("skills/docs/main-agent-contract.md");
  const codex = main.slice(main.indexOf("## Codex active joins"), main.indexOf("## Unit coordinator boundaries")).replace(/\s+/g, " ");
  for (const required of [
    /MAIN remains active/,
    /bounded `collaboration.wait_agent` joins/,
    /immediately read and consolidate/,
    /five minutes without meaningful progress/,
    /native structured status and messages before redispatch/,
    /A bounded sanctioned CI wait with a known deadline is expected progress.*unknown progress/s,
    /Never redispatch a live worker/,
    /A completed worker.s result triggers the next authorized step/,
    /Report a known blocker immediately.*without waiting for the five-minute diagnostic/s,
    /artifact\/head.*last completed step.*exact reason.*preserved work.*owner.*next action/s,
    /Pi-only.*detect-agent-stall.*not.*Codex liveness/s,
    /does not fix.*Codex.*wake/,
    /a9b0815167c27ab13719dd12d13b63e02b70d221/,
    /installed binary/,
    /while a coordinator remains active, MAIN waits for its next report.*runtime forces the coordinator to return with workers still in flight.*interim status and joins each listed child with bounded `collaboration.wait_agent`/is,
    /verify the coordinator's return and each named worker by agent id with\s+`collaboration.list_agents`/i,
    /`--entry direct --input <startup-output path>`.*payload unchanged, without waiting for an operator message/s,
    /runtime refuses the join.*immediate blocker.*agent id, worktree path and branch, and dispatches no coordinator or worker/s,
  ]) assert.match(codex, required);
  assert.match(await readRepo(setupPath), /main-agent-contract\.md#codex-active-joins/);
});

test("the initial Codex coordinator dispatch uses the fresh emitter on all public instruction surfaces", async () => {
  for (const file of ["skills/docs/main-agent-contract.md", "skills/docs/public-dev-loop-contract.md", "skills/dev-loop/SKILL.md"]) {
    const body = await readRepo(file);
    assert.match(body, /emit-coordinator-work-order\.mjs --entry fresh --harness codex`.*dispatch(?:es)? its `dispatchPayload` unchanged/s, file);
    assert.doesNotMatch(body, /gate resolve-role --conductor --harness codex/, file);
  }
});

test("Codex coordinators join every child and report forced hand-backs as interim", async () => {
  const contract = await readRepo("skills/docs/gate-coordinator-fanout-contract.md");
  const join = contract.split("<!-- rule: GATE-EXEC-HARNESS-JOIN -->")[1].split("<!-- rule:")[0];
  assert.match(join, /^- Codex: .*joins each child with bounded `collaboration.wait_agent` calls and never ends its turn while a child runs\..*runtime forces.*interim.*agent id and `joinRef`/m);
  const template = await readRepo("agents/templates/coordinator.md");
  assert.match(template, /On Codex, join every child under `GATE-EXEC-HARNESS-JOIN`/);
  assert.match(template, /forces you to return while children run.*interim status.*outside the validated final hand-back packet.*startup-output path.*agent id and `joinRef`.*worktree path and branch/);
  assert.match(await readRepo("skills/docs/main-agent-contract.md"), /- Codex: When native status shows a coordinator was forced to return.*#codex-active-joins/);
  assert.doesNotMatch(template, /On a Codex root/);
});
