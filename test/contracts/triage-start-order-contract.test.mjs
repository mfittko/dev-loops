import { assert, readRepo, test } from "../imported-assets-helpers.mjs";

const RULE = "ARTIFACT-TRIAGE-START-ORDER";
const OWNER = "skills/docs/artifact-authority-contract.md";

test("one section owns the triage and start order, and the priority, lane and release rules link it", async () => {
  assert.equal((await readRepo(OWNER)).split(`<!-- rule: ${RULE} -->`).length - 1, 1);
  const linked = [
    [OWNER, "ARTIFACT-PRIORITY-LEVELS"],
    ["skills/docs/main-agent-contract.md", "MAIN-AGENT-LANE-LIMIT"],
    ["skills/docs/release-runbook.md", "RELEASE-MILESTONE-SAVINGS-FIRST"],
    ["skills/docs/release-runbook.md", "RELEASE-PATCH-LINE-SCOPE"],
  ];
  for (const [doc, rule] of linked) {
    const section = (await readRepo(doc)).split(`<!-- rule: ${rule} -->`)[1].split(/<!-- rule: |^## /m)[0];
    assert.ok(section.includes(RULE), `${rule} names ${RULE}`);
  }
});

test("the coordinator template names the triage dispatch", async () => {
  assert.ok((await readRepo("agents/templates/coordinator.md")).includes(RULE));
});
