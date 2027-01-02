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

test("the order states one question for each call, no early second question and no marker by hand", async () => {
  const section = (await readRepo(OWNER)).split(`<!-- rule: ${RULE} -->`)[1].split(/<!-- rule: |^## /m)[0];
  for (const sentence of [
    "Ask one question in each call of the ask tool.",
    "Do not ask a question a second time before the ask hook is current.",
    "Never write a confirmation marker by hand.",
  ]) assert.ok(section.includes(sentence), sentence);
});

test("the order names the filing commands, and every filing surface states its basis", async () => {
  const section = (await readRepo(OWNER)).split(`<!-- rule: ${RULE} -->`)[1].split(/<!-- rule: |^## /m)[0];
  for (const text of [
    "--triage-draft <path>",
    "issue create --repo <owner/name> --draft <path>...",
    "A draft gets a second judge order only when the search finds a new candidate or the verdict file is invalid.",
    "`recurring`: only the five issues of `RELEASE-POST-RELEASE-RECURRING-STEPS`",
  ]) assert.ok(section.includes(text), text);
  assert.doesNotMatch(section, /filing steps 1 to 3 .*agent duties/);
  const mainAgent = await readRepo("skills/docs/main-agent-contract.md");
  const filing = mainAgent.split("<!-- rule: MAIN-AGENT-FILING-BLOCKER-ONLY -->")[1].split(/^## /m)[0];
  assert.ok(filing.includes("Approve filing for <owner/name> of tmp/issue-drafts/<64-hex>.md?"));
  assert.doesNotMatch(mainAgent, /duplicateCheck|close the new issue/);
  for (const [doc, text] of [
    ["commands/loop-enqueue.command.md", "--basis operator --draft"],
    ["skills/docs/issue-intake-procedure.md", "--basis epic"],
    ["skills/docs/sub-issue-tree-contract.md", "--basis epic"],
    ["skills/docs/release-runbook.md", "issue create --basis recurring"],
    ["skills/docs/release-runbook.md", "edit-issue.mjs --add-label v2-input"],
  ]) assert.ok((await readRepo(doc)).includes(text), `${doc} states ${text}`);
});

test("the coordinator template names the triage dispatch", async () => {
  const template = await readRepo("agents/templates/coordinator.md");
  assert.ok(template.includes(RULE));
  // The draft start of a finding: the fresh entry names it, and the delegation exception allows its judge.
  assert.match(template, /A draft start \(`startup\.triageDraft`\) runs no `loop startup`[^\n]*--triage-draft <startup\.triageDraft>/);
  assert.match(template, /third exception:[^\n]*in a draft start \(`startup\.triageDraft`/);
});
