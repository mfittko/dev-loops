import { assert, readRepo, test } from "../imported-assets-helpers.mjs";
import { assertRuleOwned } from "./_rule-helpers.mjs";
import { buildSourceTemplate } from "../../scripts/github/_role-template.mjs";

const flat = (text) => text.replace(/\s+/gu, " ");

test("review SKILL.md orders the judge phase between the fan-in ledger and the verdict post", async () => {
  const skill = flat(await readRepo("skills/review/SKILL.md"));
  const fanIn = skill.indexOf("consolidate-fanin.mjs --gate review");
  const judge = skill.indexOf("Phase 3.5 — judge");
  const durableWrite = skill.indexOf("write-gate-findings-log.mjs` with `--findings-file");
  const post = skill.indexOf("scripts/github/upsert-checkpoint-verdict.mjs --repo <owner/repo> --pr <n> --gate review");
  assert.ok(fanIn >= 0 && fanIn < judge && judge < durableWrite && durableWrite < post, `order ${[fanIn, judge, durableWrite, post]}`);
  assert.match(skill, /emit-judge-work-order\.mjs --gate review/);
  assert.match(skill, /judge-pass\.mjs --gate review/);
});

test("review SKILL.md names the unjudged-post flags and reasons", async () => {
  const skill = flat(await readRepo("skills/review/SKILL.md"));
  assert.match(skill, /--judge-spec-source unavailable --judge-unavailable-reason spec_cannot_decide/);
  assert.match(skill, /`judge_failed`/);
  assert.match(skill, /--repo <issue-owner\/issue-repo> --issue <closing-issue>/);
  assert.match(skill, /--judge-spec-source none/);
  assert.match(skill, /`resolveLinkedIssuesFromPr`/);
});

test("REVIEW-GATE-JUDGE-PHASE is owned by the comment contract and registered", async () => {
  assertRuleOwned("REVIEW-GATE-JUDGE-PHASE", "skills/docs/gate-review-comment-contract.md");
  const rules = JSON.parse(await readRepo("skills/docs/required-rules.json")).requiredRules.map((r) => r.id);
  assert.ok(rules.includes("REVIEW-GATE-JUDGE-PHASE"));
  assert.match(flat(await readRepo("skills/docs/spec-authority-contract.md")), /`pr_scope`/);
});

test("the gate runbook routes a rejudge report from step 3 to step 4, skips steps 5 to 10 and continues at step 11 with the existing ledger", () => {
  const { text: runbook } = buildSourceTemplate("gate-coordinator");
  const step3 = flat(runbook).match(/3\. Context[\s\S]*?(?= 4\. Spec identity)/)?.[0] ?? "";
  assert.match(step3, /\.rejudge/);
  assert.match(step3, /`budget_shortfall`/);
  assert.match(step3, /run step 4, skip steps 5 to 10 and continue at step 11 with the existing \S*<F>\/ledger\.json/);
});
