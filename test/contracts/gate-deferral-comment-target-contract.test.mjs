// Conformance guard for the gate tools' comment-only deferral path. No gate tool creates an issue for a
// deferred finding; a gate fix pass resolves no thread.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const CONTRACT = "skills/docs/gate-fixer-contract.md";
const JUDGE_RULES = "skills/docs/gate-judge-contract.md";

function ruleSection(text, id) {
  const start = text.indexOf(`<!-- rule: ${id} -->`);
  assert.notEqual(start, -1, `${id} marker must exist`);
  const next = text.indexOf("<!-- rule: ", start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}
const read = (file) => readFile(`${repoRoot}${file}`, "utf8");

function assertTokens(text, tokens) {
  for (const token of tokens) assert.ok(text.includes(token), `missing ${token}`);
}

test("GATE-EXEC-DEFERRAL-RECORD names the tools, fields and refusal of the comment target", async () => {
  const section = ruleSection(await read(CONTRACT), "GATE-EXEC-DEFERRAL-RECORD");
  assertTokens(section, ["`judge-pass.mjs`", "`close-gate-findings.mjs`", "`commentDeferredFindings`", "`extractLoneRefsIssue`", "`closingRelationship`", "`deferral_target_closing`", "`deferralFollowUp`", "`edit-pr.mjs`"]);
  assert.doesNotMatch(section, /ONE tracked (GitHub )?follow-up issue/, "the old one-follow-up-issue wording must not return");
  assert.doesNotMatch(section, /files ONE follow-up issue/);
});

test("GATE-EXEC-THREAD-DISPOSITION names the close tools and keeps the judge-rejected high open", async () => {
  const section = ruleSection(await read(CONTRACT), "GATE-EXEC-THREAD-DISPOSITION");
  assertTokens(section, ["`close-gate-findings.mjs`", "`reply-resolve-review-thread.mjs`", "`--disposition rejected`", "`--disposition fixed`", "`carriedFromHead`", "`declined`", "judge-rejected high", "never reject-closed"]);
  assert.doesNotMatch(section, /strict ancestor|resolving answer reply/);
  assert.doesNotMatch(section, /PR's tracked follow-up issue/);
});

test("the judge-pass deferral paragraph names no issue-creating call", async () => {
  const paragraph = (await read(JUDGE_RULES)).split("\n\n").find((p) => p.includes("`judge-pass`") && p.includes("`commentDeferredFindings`"));
  assert.ok(paragraph, "the judge-pass deferral paragraph must exist");
  assert.match(paragraph, /never creates an issue/);
  assert.doesNotMatch(paragraph, /ensureFollowUpIssue|createIssue/);
});

test("MAIN-AGENT-FILING-BLOCKER-ONLY has one owner and names the comment wrapper", async () => {
  const text = await read("skills/docs/main-agent-contract.md");
  assert.equal(text.split("<!-- rule: MAIN-AGENT-FILING-BLOCKER-ONLY -->").length, 2, "exactly one rule marker");
  assert.match(ruleSection(text, "MAIN-AGENT-FILING-BLOCKER-ONLY"), /`scripts\/github\/comment-issue\.mjs`/);
});

test("the judge `defer` bullets cite the filing rule, never create-issue.mjs", async () => {
  for (const file of [JUDGE_RULES, "agents/templates/judge.md"]) {
    const text = await read(file);
    const start = text.indexOf("- `defer` — ");
    assert.notEqual(start, -1, `${file}: the judge defer bullet must exist`);
    const bullet = text.slice(start, text.indexOf("- `reject` — ", start));
    assert.match(bullet, /`MAIN-AGENT-FILING-BLOCKER-ONLY`/, file);
    assert.doesNotMatch(bullet, /create-issue\.mjs|files it by hand|new issue is warranted/, file);
  }
});

test("the help texts state that a PR target posts no deferral comment", async () => {
  const usage = async (file, from) => {
    const text = await read(file);
    const start = text.indexOf(from);
    assert.notEqual(start, -1, `${file}: ${from} must exist`);
    return text.slice(start, text.indexOf("`.trim();", start)).replace(/\s+/g, " ");
  };
  assert.match(await usage("scripts/github/close-gate-findings.mjs", "const USAGE = `"), /A PR target posts no comment/);
  assert.match(await usage("scripts/loop/judge-pass.mjs", "The round's defers go as"), /a PR target posts no comment/);
});
