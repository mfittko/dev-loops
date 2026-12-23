// Conformance guard for the gate tools' comment-only deferral path (ADR 0092,
// amends ADR 0051). No gate tool creates an issue for a deferred finding; the
// disposition pass never defer-closes an open judge `act` thread; a gate fix
// pass posts no reply and resolves no thread, close-gate-findings closes a
// gate-authored thread. Assertions key on load-bearing tokens with bounded gaps, so a
// semantics-preserving rewording does not falsely break them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const CONTRACT = "skills/docs/gate-fixer-contract.md";
const JUDGE_RULES = "skills/docs/gate-judge-contract.md";

// The rule's own section: from its marker to the next rule marker.
function ruleSection(text, id) {
  const start = text.indexOf(`<!-- rule: ${id} -->`);
  assert.notEqual(start, -1, `${id} marker must exist`);
  const next = text.indexOf("<!-- rule: ", start + 1);
  return text.slice(start, next === -1 ? undefined : next);
}

// Structural claim check. A claim is a list of literal tokens (rule IDs, flags, fields, RFC-2119 modalities)
// that must co-occur in ONE sentence of the located block, so rewording keeps passing and a dropped literal
// or modality fails. `assertClaims` also proves both directions on the real block: a reworded copy (filler clause between tokens, sentence order reversed) passes,
// and removing a claim's last token makes exactly that claim fail.
const collapse = (text) => text.replace(/\s+/g, " ");
const sentences = (text) => collapse(text).split(/(?<=[.!?:])\s+(?=[A-Z`*(|-])/);
const missingClaims = (block, claims) => claims.filter((tokens) => !sentences(block).some((s) => tokens.every((t) => s.includes(t))));
const reword = (block, claims) => sentences(block).map((s) => (claims.find((tokens) => tokens.every((t) => s.includes(t)))?.slice(0, -1) ?? []).reduce((acc, t) => acc.replace(t, `${t} (as the contract records, without exception)`), s)).reverse().join(" ");
function assertClaims(block, claims, label) {
  assert.deepEqual(missingClaims(block, claims), [], `${label}: missing claim`);
  assert.deepEqual(missingClaims(reword(block, claims), claims), [], `${label}: a reworded copy must pass`);
  for (const tokens of claims) {
    const broken = collapse(block).split(tokens.at(-1)).join("");
    assert.ok(missingClaims(broken, claims).includes(tokens), `${label}: dropping ${tokens.at(-1)} must fail ${tokens.join(" + ")}`);
  }
}

test("GATE-EXEC-DEFERRAL-RECORD names the comment target and states no tool creates an issue", async () => {
  const section = ruleSection(await readFile(`${repoRoot}${CONTRACT}`, "utf8"), "GATE-EXEC-DEFERRAL-RECORD");
  assertClaims(section, [
    ["`judge-pass.mjs`", "`close-gate-findings.mjs`", "never creates an issue"],
    ["`tracker.provider`", "`github`", "exactly one closing issue reference"],
    ["otherwise", "the PR itself"],
    ["no closing issue reference", "lone `Refs #N [slice: <id>]` line", "`extractLoneRefsIssue`"],
    ["a bare `Refs #N` with no slice line", "two slice lines", "a cross-repository closing reference"],
    ["`commentDeferredFindings`", "fails closed before any body write", "run the same gate command again"],
    ["rewrites the PR body", "`edit-pr.mjs`", "becomes `Refs #N`"],
    ["`closingRelationship`", "`judge-pass.mjs`", "`close-gate-findings.mjs`"],
    ["`merge-pr.mjs` refuses", "`deferral_target_closing`"],
    ["`merge-pr.mjs` refuses", "a Non-goals reopen line naming that issue"],
    ["a last slice", "`commentDeferredFindings`", "writes no PR body", "keeps the closing reference"],
    ["`closingRelationship`", "released: false", "recovery: null"],
    ["`merge-pr.mjs` posts ONE comment on the release issue", "`deferralFollowUp`"],
    ["The step skips when no bullet remains", "`postMerge.deferralFollowUp`"],
    ["`merge-pr.mjs` creates no issue either", "a last slice", "the release issue"],
    ["ONE batched", "deferral comment"],
    ["never selects", "`act`", "prior round"],
    ["target is the PR itself", "neither tool posts a deferral comment"],
    ["only when the judge disposed", "`defer`"],
    ["On a linked spec issue target", "deferral comment is written for every deferral"],
  ], "GATE-EXEC-DEFERRAL-RECORD");
  assert.doesNotMatch(section, /ONE tracked (GitHub )?follow-up issue/, "the old one-follow-up-issue wording must not return");
  assert.doesNotMatch(section, /files ONE follow-up issue/);
});

test("GATE-EXEC-THREAD-DISPOSITION states the act-thread exclusion and that a gate fix pass posts no reply and resolves no thread", async () => {
  const section = ruleSection(await readFile(`${repoRoot}${CONTRACT}`, "utf8"), "GATE-EXEC-THREAD-DISPOSITION");
  assertClaims(section, [
    ["never selects", "did not dispose", "`defer`"],
    ["current round's ledger", "decides first"],
    ["prior local ledgers", "decide"],
    ["Only a reject", "judge: <disposition>", "a defer needs ledger evidence"],
    ["`act`", "no stamp", "no reply", "no resolve", "no deferral comment entry", "fixed-act close", "judge rerun"],
    ["A gate fix pass", "posts no reply", "resolves no thread"],
    ["`close-gate-findings.mjs`", "closes a gate-authored judge `act` thread", "evidence-only", "PR-body act close"],
    ["`carriedVerdict: clean`", "carried"],
    ["`carriedFromHead`", "review head"],
    ["an act ledger whose head differs from the review head"],
    ["an act ledger at the review head never closes"],
    ["`declined` array", "`{ id, reason }`"],
    ["`reply-resolve-review-thread.mjs`", "`--disposition rejected`", "`--disposition fixed`"],
    ["a question the judge disposed `reject`", "answered or not"],
    ["count a declined act item as closed", "need no operator focus file"],
  ], "GATE-EXEC-THREAD-DISPOSITION");
  assert.doesNotMatch(section, /strict ancestor|resolving answer reply/);
  assert.doesNotMatch(section, /PR's tracked follow-up issue/);
});

test("the judge-pass paragraph names the comment target, the act-thread exclusion, and states judge-pass never creates an issue", async () => {
  const text = await readFile(`${repoRoot}${JUDGE_RULES}`, "utf8");
  // Located by its literals (the `judge-pass` bridge and the deferral writer), not by an opening sentence.
  const paragraph = text.split("\n\n").find((p) => p.includes("`judge-pass`") && p.includes("`commentDeferredFindings`"));
  assert.ok(paragraph, "the judge-pass deferral paragraph must exist");
  assertClaims(paragraph, [
    ["`judge-pass`", "never creates an issue"],
    ["linked spec issue", "the PR itself"],
    ["`act`", "never defer-closed", "judge rerun", "`GATE-EXEC-THREAD-DISPOSITION`"],
  ], "judge-pass deferral paragraph");
  assert.doesNotMatch(paragraph, /ensureFollowUpIssue|createIssue/);
});

test("MAIN-AGENT-FILING-BLOCKER-ONLY limits runner filings to blockers and operator-approved high-value fixes", async () => {
  const text = await readFile(`${repoRoot}skills/docs/main-agent-contract.md`, "utf8");
  assert.equal(text.split("<!-- rule: MAIN-AGENT-FILING-BLOCKER-ONLY -->").length, 2, "exactly one rule marker");
  const section = ruleSection(text, "MAIN-AGENT-FILING-BLOCKER-ONLY");
  assert.match(section, /files a new issue from a runner finding only\s+when the finding blocks a merge or deadlocks a PR/);
  assert.match(section, /operator may also instruct filing a high-value fix through the approval question/);
  assert.match(section, /Post other findings on the existing target issue or epic via `scripts\/github\/comment-issue\.mjs`/);
});

test("the judge `defer` bullets file a new issue only for a blocker, never via create-issue.mjs", async () => {
  for (const file of [JUDGE_RULES, "agents/templates/judge.md"]) {
    const text = await readFile(`${repoRoot}${file}`, "utf8");
    const start = text.indexOf("- `defer` — ");
    assert.notEqual(start, -1, `${file}: the judge defer bullet must exist`);
    const bullet = text.slice(start, text.indexOf("- `reject` — ", start));
    assertClaims(bullet, [
      ["batched", "deferral comment"],
      ["new issue", "only when", "blocker", "`MAIN-AGENT-FILING-BLOCKER-ONLY`"],
    ], file);
    assert.doesNotMatch(bullet, /create-issue\.mjs|files it by hand|new issue is warranted/, `${file}`);
  }
});

test("GATE-EXEC-THREAD-DISPOSITION reject-closes judge-rejected medium, low and nit threads and keeps a judge-rejected high open (ADR 0144)", async () => {
  const section = ruleSection(await readFile(`${repoRoot}${CONTRACT}`, "utf8"), "GATE-EXEC-THREAD-DISPOSITION");
  assertClaims(section, [
    ["close-gate-findings.mjs", "reject-closes", "medium, low or nit"],
    ["judge-rejected high", "never reject-closed", "roundCapReached"],
  ], "judge-rejected reject-close scope");
});

test("the help texts and the judge defer bullet state that a PR target posts no deferral comment", async () => {
  const usage = async (file, from) => {
    const text = await readFile(`${repoRoot}${file}`, "utf8");
    const start = text.indexOf(from);
    assert.notEqual(start, -1, `${file}: ${from} must exist`);
    return text.slice(start, text.indexOf("`.trim();", start));
  };
  assertClaims(await usage("scripts/github/close-gate-findings.mjs", "const USAGE = `"), [
    ["A PR target posts no comment", "thread marker", "Details marker", "Deferred, Rejected or Not judged"],
  ], "close-gate-findings help");
  assertClaims(await usage("scripts/loop/judge-pass.mjs", "The round's defers go as"), [
    ["ONE batched comment", "spec issue target only", "a PR target posts no comment"],
  ], "judge-pass help");
  const judge = await readFile(`${repoRoot}agents/templates/judge.md`, "utf8");
  const start = judge.indexOf("- `defer` — ");
  assertClaims(judge.slice(start, judge.indexOf("- `reject` — ", start)), [
    ["batched deferral comment", "linked spec issue target", "on a PR target no comment is posted"],
  ], "agents/templates/judge.md defer bullet");
});
