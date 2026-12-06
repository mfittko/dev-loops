import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { computeSpecDigest, requireSpecFromBody } from "@dev-loops/core/loop/spec-authority";
import { draftGateLedgerHead, isMatrixPathOnlySpecChange, parseWaiveAdrTripwireCliArgs, runCli, specDigestCurrency, waiveAdrTripwire } from "../../scripts/github/waive-adr-tripwire.mjs";
import { hasSpikePrMarker } from "../../scripts/github/_spike-pr-marker.mjs";
import { captureStream } from "../_helpers.mjs";
import { PATH_ONLY_BODY, RECORDED_BODY } from "../fixtures/stale-spec-digest-bodies.mjs";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mjs";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mjs";

const HEAD = "d".repeat(40);
const CONTRACT = "skills/docs/x-contract.md";
const ISSUE_BODY = [
  "## Acceptance criteria",
  "",
  "- [ ] The contract doc states the rule.",
  "",
  "## Definition of done",
  "",
  "- [ ] The doc edit is merged.",
  "",
  "## AC / DoD matrix",
  "",
  "| Acceptance criterion | Completion evidence |",
  "| --- | --- |",
  `| The contract doc states the rule. | \`${CONTRACT}\` carries the rule text. |`,
  "",
  "## Non-goals",
  "",
  "- Nothing else changes.",
  "",
].join("\n");
const DIGEST = computeSpecDigest(requireSpecFromBody(ISSUE_BODY));
const PR_BODY = "Summary.\n\nCloses #7\n";
const AUTH = { inForce: true, record: { grantedBy: "operator", grantedAt: "2026-10-01", expires: "2026-12-01", reason: "contract doc edits" } };
const OPTIONS = { repo: "o/n", pr: 9 };

// Blocks until the body carries the writer's line, like the real tripwire at the pinned head.
const blockUntilWaived = async ({ prBody = "" } = {}) => (prBody.includes(`standing-authorization head=${HEAD}`)
  ? { outcome: "pass", satisfiedBy: "waiver", triggers: [{ type: "contract-doc", path: CONTRACT }] }
  : { outcome: "block", triggers: [{ type: "contract-doc", path: CONTRACT }] });

function harness(over = {}) {
  const edits = [];
  const deps = {
    readStandingAuthorization: () => AUTH,
    detectOriginSlug: () => "o/n",
    fetchDefaultBranch: async () => "main",
    fetchBaseBranch: () => {},
    fetchPr: async () => ({ body: PR_BODY, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
    fetchIssueBody: async () => ISSUE_BODY,
    fetchIssueBodyHistory: async () => [],
    evaluateAdrTripwire: blockUntilWaived,
    fetchDraftGateEvidence: async () => ({ currentHeadClean: true }),
    readRecordedSpecDigest: async () => DIGEST,
    editPr: async (opts, rt) => { edits.push({ opts, rt }); return { ok: true }; },
    ...over,
  };
  return { edits, deps, run: () => waiveAdrTripwire(OPTIONS, deps) };
}

async function assertRefusal(over, reason) {
  const { edits, run } = harness(over);
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.refused, true);
  assert.equal(result.reason, reason, JSON.stringify(result));
  assert.equal(edits.length, 0, "the body stays unchanged on a refusal");
  return result;
}

test("writes the head-pinned line through the edit-pr write path when every check passes", async () => {
  const { edits, run } = harness();
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.action, "waiver_written");
  assert.equal(result.line, `adr-tripwire:allow standing-authorization head=${HEAD} issue=7 granted-by=operator expires=2026-12-01 paths=${CONTRACT}`);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].rt.waiverWriter, true);
  assert.equal(edits[0].rt.currentBody, PR_BODY);
  assert.equal(edits[0].opts.body, `Summary.\n\nCloses #7\n\n${result.line}\n`);
});

test("replaces an earlier standing-authorization line and keeps every other line", async () => {
  const old = `adr-tripwire:allow standing-authorization head=${"e".repeat(40)} issue=7 granted-by=operator expires=2026-12-01 paths=${CONTRACT}`;
  const body = `Summary.\n\nCloses #7\n\n${old}\nTrailing note.\n`;
  const { edits, run } = harness({
    fetchPr: async () => ({ body, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
  });
  const result = await run();
  assert.equal(result.ok, true);
  assert.ok(!edits[0].opts.body.includes(old));
  assert.ok(edits[0].opts.body.includes("Trailing note."));
  assert.equal(edits[0].opts.body.match(/adr-tripwire:allow/g).length, 1);
});

test("refuses with waiver_ineffective when the composed body still blocks (earlier bare marker)", async () => {
  const body = "Summary.\n\nCloses #7\n\nadr-tripwire:allow\n";
  await assertRefusal({
    fetchPr: async () => ({ body, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
    evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: CONTRACT }] }),
  }, "waiver_ineffective");
});

for (const state of ["missing", "malformed", "over_long", "expired"]) {
  test(`refuses with no_standing_authorization when the record is ${state}`, async () => {
    const result = await assertRefusal({ readStandingAuthorization: () => ({ inForce: false, state, detail: state }) }, "no_standing_authorization");
    assert.equal(result.state, state);
  });
}

test("refuses with repo_mismatch when the checkout origin is not --repo", async () => {
  await assertRefusal({ detectOriginSlug: () => "fork/n" }, "repo_mismatch");
  await assertRefusal({ detectOriginSlug: () => null }, "repo_mismatch");
});

test("reads the standing authorization from the GitHub default branch, not the local origin/HEAD", async () => {
  let seen;
  const { run } = harness({
    fetchDefaultBranch: async () => "trunk",
    readStandingAuthorization: (args) => { seen = args.defaultBranch; return AUTH; },
  });
  assert.equal((await run()).ok, true);
  assert.equal(seen, "trunk");
});

test("refuses when GitHub reports no default branch", async () => {
  await assertRefusal({ fetchDefaultBranch: async () => null }, "no_standing_authorization");
});

test("refuses a lightweight PR on the pr_body path (no closing issue)", async () => {
  await assertRefusal({ fetchPr: async () => ({ body: "Summary only.", headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [] } }) }, "lightweight_pr_body_path");
});

const refsPr = (body) => async () => ({ body, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [] } });

test("a Refs-linked tracker issue with a matrix passes the link check", async () => {
  const fetched = [];
  const { run } = harness({
    fetchPr: refsPr("Slice.\n\nRefs #5\nRefs #7\n"),
    fetchIssueBody: async ({ issue }) => { fetched.push(issue); return issue === 7 ? ISSUE_BODY : "Epic, no matrix."; },
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.issue, 7);
  assert.deepEqual(fetched.sort((a, b) => a - b), [5, 7]);
});

test("a Refs inside a code span or fence is no link", async () => {
  await assertRefusal({ fetchPr: refsPr("Summary `Refs #7`\n\n```\nRefs #8\n```\n") }, "lightweight_pr_body_path");
});

test("refuses two matrix-carrying Refs targets and names both", async () => {
  const result = await assertRefusal({ fetchPr: refsPr("Refs #7\nRefs #8\n") }, "ambiguous_refs_tracker_issue");
  assert.match(result.detail, /#7, #8 carry/u);
});

for (const body of ["Refs #7, #8\n", "Refs #7 and #8\n", "Refs #7, #8 and #9\n"]) {
  test(`a Refs list ${JSON.stringify(body)} feeds every number to the ambiguity check`, async () => {
    const result = await assertRefusal({ fetchPr: refsPr(body) }, "ambiguous_refs_tracker_issue");
    assert.deepEqual(result.issues, [...body.matchAll(/#(\d+)/gu)].map((m) => Number(m[1])));
  });
}

test("an unreadable only Refs target refuses issue_matrix_invalid naming the read failure", async () => {
  const result = await assertRefusal({
    fetchPr: refsPr("Refs #7\n"),
    fetchIssueBody: async () => { throw new Error("gh issue view failed"); },
  }, "issue_matrix_invalid");
  assert.match(result.detail, /#7 could not be read/u);
});

test("a readable matrix-less first target does not hide an unreadable later target", async () => {
  const result = await assertRefusal({
    fetchPr: refsPr("Refs #5\nRefs #6\n"),
    fetchIssueBody: async ({ issue }) => { if (issue === 6) throw new Error("gh issue view failed"); return "Epic, no matrix."; },
  }, "issue_matrix_invalid");
  assert.match(result.detail, /#5 has no valid AC \/ DoD matrix/u);
  assert.match(result.detail, /unreadable Refs targets: #6/u);
});

test("an unreadable first target does not hide an unreadable later target", async () => {
  const result = await assertRefusal({
    fetchPr: refsPr("Refs #5\nRefs #6\n"),
    fetchIssueBody: async () => { throw new Error("gh issue view failed"); },
  }, "issue_matrix_invalid");
  assert.match(result.detail, /#5 could not be read/u);
  assert.match(result.detail, /unreadable Refs targets: #6/u);
});

test("an unreadable Refs target is treated as non-matrix-carrying", async () => {
  const { run } = harness({
    fetchPr: refsPr("Refs #5\nRefs #6\nRefs #7\n"),
    fetchIssueBody: async ({ issue }) => { if (issue === 6) throw new Error("gh issue view failed"); return issue === 7 ? ISSUE_BODY : "Epic, no matrix."; },
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.issue, 7);
});

test("Refs forms outside the accepted shape are no link", async () => {
  await assertRefusal({ fetchPr: refsPr("Refs 7\n") }, "lightweight_pr_body_path");
});

test("a Refs body whose GitHub closing reference differs refuses not_exactly_one_tracker_issue", async () => {
  await assertRefusal({
    fetchPr: async () => ({ body: "Refs #7\n", headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 99 }] } }),
  }, "not_exactly_one_tracker_issue");
});

test("a closing keyword makes Refs lines inert", async () => {
  const fetched = [];
  const { run } = harness({
    fetchPr: refsPr("Closes #7\nRefs #8\n"),
    fetchIssueBody: async ({ issue }) => { fetched.push(issue); return ISSUE_BODY; },
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.issue, 7);
  assert.deepEqual(fetched, [7]);
});

test("a same-repo full-form Refs is a link and a cross-repo one is ignored", async () => {
  const fetched = [];
  const { run } = harness({
    fetchPr: refsPr("Refs x/y#5\nRefs o/n#7\n"),
    fetchIssueBody: async ({ issue }) => { fetched.push(issue); return ISSUE_BODY; },
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.issue, 7);
  assert.deepEqual(fetched, [7]);
});

test("Refs targets without any matrix refuse issue_matrix_invalid", async () => {
  await assertRefusal({ fetchPr: refsPr("Refs #7\n"), fetchIssueBody: async () => "no matrix" }, "issue_matrix_invalid");
});

test("refuses a PR that links more than one tracker issue, or whose GitHub link disagrees with the body", async () => {
  await assertRefusal({ fetchPr: async () => ({ body: "Closes #7\nFixes #8", headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }, { number: 8 }] } }) }, "not_exactly_one_tracker_issue");
  await assertRefusal({ fetchPr: async () => ({ body: PR_BODY, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 99 }] } }) }, "not_exactly_one_tracker_issue");
});

test("refuses a cross-repo closing reference", async () => {
  await assertRefusal({ fetchPr: async () => ({ body: "Closes other/repo#7", headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [] } }) }, "not_exactly_one_tracker_issue");
  await assertRefusal({ fetchPr: async () => ({ body: PR_BODY, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7, repository: { name: "repo", owner: { login: "other" } } }] } }) }, "not_exactly_one_tracker_issue");
});

test("a cross-repo closing keyword inside a fence or code span is no cross-repo closing reference", async () => {
  const body = `${PR_BODY}\n\`\`\`\nCloses other/repo#9\n\`\`\`\n\nAlso \`Fixes other/repo#10\` as an example.\n`;
  const { run } = harness({
    fetchPr: async () => ({ body, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("refuses when the tripwire does not block", async () => {
  await assertRefusal({ evaluateAdrTripwire: async () => ({ outcome: "pass", satisfiedBy: "adr", triggers: [] }) }, "tripwire_not_blocking");
});

const trigger = (t) => async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: CONTRACT }, t] });
for (const t of [
  { type: "gate-config", path: "packages/core/src/config/extension-defaults.yaml" },
  { type: "rule-modality-reversal", path: CONTRACT, ruleId: "R-X", from: "must", to: "should" },
  { type: "rule-modality-reversal", path: CONTRACT, ruleId: "R-GONE", from: "must", to: "none" },
  { type: "unresolvable-rule-scan", path: CONTRACT },
  { type: "standing-authorizations-change", path: ".devloops" },
  { type: "devloops-proportionality", path: ".devloops", fields: ["localImplementation.lightMode.maxFiles"] },
]) {
  test(`refuses an ineligible ${t.type} trigger${t.ruleId ? ` (${t.ruleId})` : ""}`, async () => {
    await assertRefusal({ evaluateAdrTripwire: trigger(t) }, "ineligible_trigger");
  });
}

test("refuses a contract doc not named in the issue matrix", async () => {
  const result = await assertRefusal({
    evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: "skills/docs/other-contract.md" }] }),
  }, "contract_doc_not_in_matrix");
  assert.deepEqual(result.missing, ["skills/docs/other-contract.md"]);
});

test("refuses when the linked issue has no valid AC / DoD matrix", async () => {
  await assertRefusal({ fetchIssueBody: async () => ISSUE_BODY.replace(/\| The contract doc[^\n]*\n/, "") }, "issue_matrix_invalid");
});

test("refuses without a clean draft_gate verdict on the current head", async () => {
  await assertRefusal({ fetchDraftGateEvidence: async () => ({ currentHeadClean: false }) }, "no_clean_draft_gate");
});

test("refuses when the recorded specDigest differs from the issue's current digest, or is missing", async () => {
  let historyCalls = 0;
  await assertRefusal({ readRecordedSpecDigest: async () => "sha256:stale", fetchIssueBodyHistory: async () => { historyCalls++; return []; } }, "spec_digest_mismatch");
  assert.equal(historyCalls, 1, "a stale digest looks up the edit history once");
  await assertRefusal({ readRecordedSpecDigest: async () => null }, "spec_digest_unrecorded");
  await assertRefusal({ fetchIssueBody: async () => "no spec here" }, "issue_matrix_invalid");
});

// ADR 0301: the prior body lacks the backticked contract path that ISSUE_BODY adds to a matrix row.
const PRIOR_BODY = ISSUE_BODY.replace(`\`${CONTRACT}\` carries`, "carries");
const PRIOR_DIGEST = computeSpecDigest(requireSpecFromBody(PRIOR_BODY));
const historyOf = (...bodies) => ({ readRecordedSpecDigest: async () => PRIOR_DIGEST, fetchIssueBodyHistory: async () => bodies });

test("a matrix-path-only edit found in the issue edit history keeps the proof valid", async () => {
  assert.notEqual(PRIOR_DIGEST, DIGEST);
  const { edits, run } = harness(historyOf(ISSUE_BODY, PRIOR_BODY));
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(edits.length, 1);
});

test("the shared stale-spec body pair (also read by the detector) keeps the proof valid", async () => {
  const { run } = harness({
    fetchIssueBody: async () => PATH_ONLY_BODY,
    readRecordedSpecDigest: async () => computeSpecDigest(requireSpecFromBody(RECORDED_BODY)),
    fetchIssueBodyHistory: async () => [RECORDED_BODY],
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("draftGateLedgerHead prefers the converged origin, then the carried origin, then the head", () => {
  assert.equal(draftGateLedgerHead({ convergedFromHeadSha: "c", carriedFrom: "k" }, HEAD), "c");
  assert.equal(draftGateLedgerHead({ carriedFrom: "k" }, HEAD), "k");
  assert.equal(draftGateLedgerHead({}, HEAD), HEAD);
  assert.equal(draftGateLedgerHead(undefined, HEAD), HEAD);
});

test("specDigestCurrency names how the recorded digest relates to the current body", async () => {
  const run = (recordedDigest, history, issueBody = ISSUE_BODY) => specDigestCurrency({ recordedDigest, issueBody, triggerPaths: [CONTRACT], fetchHistory: history });
  assert.deepEqual(await run(DIGEST, async () => []), { since: "current", historyError: "" });
  assert.equal((await run(PRIOR_DIGEST, async () => [PRIOR_BODY])).since, "ok");
  assert.equal((await run(PRIOR_DIGEST, async () => [PRIOR_BODY], ISSUE_BODY.replace("Nothing else changes.", "Something else."))).since, "edit_goes_beyond");
  assert.equal((await run("sha256:stale", async () => [PRIOR_BODY])).since, "no_prior_revision");
  assert.deepEqual(await run("sha256:stale", async () => { throw new Error("graphql failed"); }), { since: "history_unavailable", historyError: "graphql failed" });
});

test("a connector word plus a path (the issue 3366 edit) keeps the proof valid; a non-connector word refuses", async () => {
  const withWords = (words) => PRIOR_BODY.replace("carries", `${words} \`${CONTRACT}\` carries`);
  const inPrior = withWords("in");
  const inBody = ISSUE_BODY.replace(`\`${CONTRACT}\` carries`, `in \`${CONTRACT}\` carries`);
  const digest = computeSpecDigest(requireSpecFromBody(inPrior));
  const accepted = await harness({ readRecordedSpecDigest: async () => digest, fetchIssueBody: async () => inBody, fetchIssueBodyHistory: async () => [inPrior] }).run();
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const notBody = ISSUE_BODY.replace(`\`${CONTRACT}\` carries`, `not \`${CONTRACT}\` carries`);
  await assertRefusal({ readRecordedSpecDigest: async () => PRIOR_DIGEST, fetchIssueBody: async () => notBody, fetchIssueBodyHistory: async () => [PRIOR_BODY] }, "spec_digest_mismatch");
});

test("a connector without an adjacent added path, or a hidden word in an HTML comment, refuses", async () => {
  const refuseBody = (body) => assertRefusal({ readRecordedSpecDigest: async () => PRIOR_DIGEST, fetchIssueBody: async () => body, fetchIssueBodyHistory: async () => [PRIOR_BODY] }, "spec_digest_mismatch");
  await assertRefusal({ readRecordedSpecDigest: async () => DIGEST, fetchIssueBody: async () => ISSUE_BODY.replaceAll("states the rule.", "and states the rule."), fetchIssueBodyHistory: async () => [ISSUE_BODY] }, "spec_digest_mismatch");
  await refuseBody(ISSUE_BODY.replace(`\`${CONTRACT}\` carries`, `<!-- not --> \`${CONTRACT}\` carries`));
});

test("any other issue edit since the recorded digest still refuses spec_digest_mismatch", async () => {
  const changed = (from, to) => PRIOR_BODY.replaceAll(from, to);
  const addedRow = ISSUE_BODY.replace("\n\n## Non-goals", "\n| A second criterion states another rule. | `skills/docs/y-contract.md` carries the second rule text. |\n\n## Non-goals");
  assert.notEqual(addedRow, ISSUE_BODY);
  const cases = {
    "changed criterion text": { prior: changed("states the rule.", "states the new rule.") },
    "added row": { prior: PRIOR_BODY, current: addedRow },
    "changed non-goal": { prior: changed("Nothing else changes.", "Something else changes.") },
  };
  for (const { prior, current } of Object.values(cases)) {
    const digest = computeSpecDigest(requireSpecFromBody(prior));
    await assertRefusal({ readRecordedSpecDigest: async () => digest, ...(current ? { fetchIssueBody: async () => current } : {}), fetchIssueBodyHistory: async () => [prior] }, "spec_digest_mismatch");
  }
  await assertRefusal(historyOf(), "spec_digest_mismatch");
  const failed = await assertRefusal({ ...historyOf(PRIOR_BODY), fetchIssueBodyHistory: async () => { throw new Error("graphql failed"); } }, "spec_digest_mismatch");
  assert.match(failed.detail, /could not be fetched: graphql failed/u);
});

test("punctuation regrouping, a stray semicolon, a mid-sentence insertion and a non-trigger path refuse", () => {
  const specBody = (text) => `## Acceptance criteria\n\n- [ ] ${text}\n\n## Definition of done\n\n- [ ] Done.\n\n## AC / DoD matrix\n\n| Acceptance criterion | Completion evidence |\n| --- | --- |\n| ${text} | Done. |\n\n## Non-goals\n\n- Nothing.\n`;
  const X = "skills/docs/x-contract.md";
  const check = (prior, cur, paths = [X]) => isMatrixPathOnlySpecChange(specBody(prior), specBody(cur), paths);
  assert.equal(check("Refuse when A or B and C.", "Refuse when ( A or B ) and C."), false);
  assert.equal(check("The rule is stated", `The rule is stated ; in \`${X}\``), false);
  assert.equal(check("Any other change still refuses.", `Any other change in \`${X}\` still refuses.`), false);
  assert.equal(check("The rule is stated", "The rule is stated `skills/docs/y-contract.md`"), false);
  assert.equal(check("Return `false` when stale.", `Return \`false\` in \`${X}\` when stale.`), false);
  assert.equal(check("The rule is stated", `The rule is stated in \`${X}\`, \`skills/docs/y-contract.md\`.`, [X, "skills/docs/y-contract.md"]), true);
  assert.equal(check("The contract doc states the rule.", `The contract doc states the rule (see \`${X}\`).`), true);
  assert.equal(check("The contract doc states the rule.", `The contract doc states (see the rule \`${X}\`).`), false);
  assert.equal(check("The rule.", "The rule ."), false);
  assert.equal(check("The rule.", "The rule ( see )."), false);
  const A = "skills/docs/a-contract.md";
  assert.equal(check(`\`${A}\` and the tests`, `\`${A}\` and \`${X}\` and the tests`), true);
  assert.equal(check(`Stated in \`${A}\`.`, `Stated in \`${A}\` and \`${X}\`.`), true);
  assert.equal(check(`Stated in \`${A}\`.`, `Stated in \`${A}\` and only \`${X}\`.`), false);
});

test("the default history fetch parses userContentEdits and passes the issue number", async () => {
  const calls = [];
  const payload = { data: { repository: { issue: { userContentEdits: { nodes: [{ diff: PRIOR_BODY }, { diff: null }] } } } } };
  const runChild = async (_cmd, args) => { calls.push(args); return { code: 0, stdout: JSON.stringify(payload), stderr: "" }; };
  const { edits, deps } = harness({ readRecordedSpecDigest: async () => PRIOR_DIGEST, runChild });
  delete deps.fetchIssueBodyHistory;
  const result = await waiveAdrTripwire(OPTIONS, deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(edits.length, 1);
  assert.ok(calls[0].includes("i=7") && calls[0].includes("-F"));
});

test("post-ready path: a clean pre_approval_gate at head with a matching digest writes the line", async () => {
  const reads = [];
  const { edits, run } = harness({
    fetchDraftGateEvidence: async () => ({ currentHeadClean: false, preApprovalCurrentHeadClean: true }),
    readRecordedSpecDigest: async ({ gate }) => { reads.push(gate); return DIGEST; },
  });
  const result = await run();
  assert.equal(result.action, "waiver_written");
  assert.deepEqual(reads, ["pre_approval_gate"]);
  assert.equal(edits.length, 1);
});

test("both gates clean at head: a stale draft_gate digest falls through to a matching pre_approval_gate digest", async () => {
  const both = { fetchDraftGateEvidence: async () => ({ currentHeadClean: true, preApprovalCurrentHeadClean: true }) };
  const reads = [];
  const { edits, run } = harness({ ...both, readRecordedSpecDigest: async ({ gate }) => { reads.push(gate); return gate === "draft_gate" ? "sha256:stale" : DIGEST; } });
  assert.equal((await run()).action, "waiver_written");
  assert.deepEqual(reads, ["draft_gate", "pre_approval_gate"]);
  assert.equal(edits.length, 1);
  await assertRefusal({ ...both, readRecordedSpecDigest: async () => "sha256:stale" }, "spec_digest_mismatch");
  await assertRefusal({ ...both, readRecordedSpecDigest: async () => null }, "spec_digest_unrecorded");
});

test("post-ready path: a mismatched pre_approval_gate digest refuses, and neither gate clean refuses typed", async () => {
  const pre = { fetchDraftGateEvidence: async () => ({ currentHeadClean: false, preApprovalCurrentHeadClean: true }) };
  await assertRefusal({ ...pre, readRecordedSpecDigest: async () => "sha256:stale" }, "spec_digest_mismatch");
  await assertRefusal({ fetchDraftGateEvidence: async () => ({ currentHeadClean: false, preApprovalCurrentHeadClean: false }) }, "no_clean_draft_gate");
});

const NO_VERDICT = { fetchDraftGateEvidence: async () => ({ currentHeadClean: false, preApprovalCurrentHeadClean: false }) };

test("no clean verdict refuses no_clean_draft_gate and names gate-coordination, never a cap-round proof (ADR 0324)", async () => {
  const result = await assertRefusal(NO_VERDICT, "no_clean_draft_gate");
  assert.match(result.detail, /loop gate-coordination --repo o\/n --pr 9/);
  assert.doesNotMatch(result.detail, /cap-round/);
});

test("parse and CLI: --repo and --pr are required; a refusal exits 1 with a typed stderr reason", async () => {
  assert.throws(() => parseWaiveAdrTripwireCliArgs(["--repo", "o/n"]), /requires --repo and --pr/);
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "9"], {
    stdout,
    stderr,
    detectOriginSlug: () => "o/n",
    fetchDefaultBranch: async () => "main",
    readStandingAuthorization: () => ({ inForce: false, state: "missing", detail: "none" }),
  });
  assert.equal(code, 1);
  assert.equal(JSON.parse(stderr.get()).reason, "no_standing_authorization");
  assert.equal(stdout.get(), "");
});

test("CLI: a malformed --fields spec exits 2 before any write path runs", async () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(["--repo", "o/n", "--pr", "9", "--fields", "a.b"], {
    stdout,
    stderr,
    detectOriginSlug: () => { throw new Error("must not run"); },
  });
  assert.equal(code, 2);
  assert.match(stderr.get(), /BASE-JQ-OUTPUT-GUARANTEE/);
  assert.equal(stdout.get(), "");
});

test("the real edit-pr write path accepts the writer's line (no waiver-line refusal) and issues one gh pr edit", async () => {
  const { editPr } = await import("../../scripts/github/edit-pr.mjs");
  const calls = [];
  const run = async (_cmd, args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; };
  const result = await waiveAdrTripwire(OPTIONS, {
    readStandingAuthorization: () => AUTH,
    detectOriginSlug: () => "o/n",
    fetchDefaultBranch: async () => "main",
    fetchPr: async () => ({ body: PR_BODY, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
    fetchIssueBody: async () => ISSUE_BODY,
    evaluateAdrTripwire: blockUntilWaived,
    fetchDraftGateEvidence: async () => ({ currentHeadClean: true }),
    readRecordedSpecDigest: async () => DIGEST,
    runChild: run,
    editPr: (opts, rt) => editPr(opts, { ...rt, fetchPrContext: async () => ({ headRefName: "issue-7", closingIssuesReferences: [], body: PR_BODY }) }),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const edit = calls.find((a) => a[0] === "pr" && a[1] === "edit");
  assert.ok(edit.join(" ").includes("adr-tripwire:allow standing-authorization"));
  assert.equal(calls.length, 1);
});

test("a thrown writer error is a typed writer_error refusal, and both tripwire evaluations use the injected clock", async () => {
  const nows = [];
  const fixedNow = new Date("2026-01-01T00:00:00Z");
  const { run } = harness({
    now: fixedNow,
    evaluateAdrTripwire: async (input) => { nows.push(input.now); return blockUntilWaived(input); },
  });
  await run();
  assert.equal(nows.length, 2);
  assert.ok(nows.every((n) => n === fixedNow));
  let stderr = "";
  const code = await runCli(["--repo", "o/n", "--pr", "9"], {
    stdout: { write() {} },
    stderr: { write: (s) => { stderr += s; } },
    detectOriginSlug: () => "o/n",
    fetchDefaultBranch: async () => "main",
    readStandingAuthorization: () => { throw new Error("gh exploded"); },
  });
  assert.equal(code, 1);
  const payload = JSON.parse(stderr);
  assert.equal(payload.reason, "writer_error");
  assert.equal(payload.refused, true);
  assert.match(payload.detail, /gh exploded/);
});

test("fetches the PR base branch and refuses when the fetch fails", async () => {
  const seen = [];
  const { run } = harness({
    fetchPr: async () => ({ body: "Closes #7", headRefOid: HEAD, baseRefName: "release-x", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
    fetchBaseBranch: (branch) => seen.push(branch),
  });
  await run();
  assert.deepEqual(seen, ["release-x"]);
  await assertRefusal({ fetchBaseBranch: () => { throw new Error("offline"); } }, "base_fetch_failed");
});

const SOURCE = "a".repeat(40);
const converged = { currentHeadClean: true, draftGateMarker: { headSha: HEAD, convergedFromHeadSha: SOURCE } };
const carried = { currentHeadClean: true, draftGateMarker: { headSha: HEAD, carriedFrom: SOURCE } };

test("a converged or carried draft_gate marker reads the ledger at the head it names", async () => {
  for (const marker of [converged, carried]) {
    const reads = [];
    const { edits, run } = harness({
      fetchDraftGateEvidence: async () => marker,
      readRecordedSpecDigest: async ({ headSha, gate }) => { reads.push([gate, headSha]); return DIGEST; },
    });
    assert.equal((await run()).action, "waiver_written");
    assert.deepEqual(reads, [["draft_gate", SOURCE]]);
    assert.equal(edits.length, 1);
  }
});

test("an unconverged marker and a pre_approval_gate source read the current head", async () => {
  const cases = [
    { currentHeadClean: true, draftGateMarker: { headSha: HEAD } },
    { currentHeadClean: false, preApprovalCurrentHeadClean: true, draftGateMarker: { headSha: HEAD, convergedFromHeadSha: SOURCE } },
  ];
  for (const evidence of cases) {
    const reads = [];
    const { run } = harness({ fetchDraftGateEvidence: async () => evidence, readRecordedSpecDigest: async ({ headSha }) => { reads.push(headSha); return DIGEST; } });
    assert.equal((await run()).action, "waiver_written");
    assert.deepEqual(reads, [HEAD]);
  }
});

test("a carried pre_approval_gate marker reads the ledger at its carriedFrom head", async () => {
  const reads = [];
  const { edits, run } = harness({
    fetchDraftGateEvidence: async () => ({ currentHeadClean: false, preApprovalCurrentHeadClean: true, preApprovalGateMarker: { headSha: HEAD, carriedFrom: SOURCE } }),
    readRecordedSpecDigest: async ({ headSha, gate }) => { reads.push([gate, headSha]); return DIGEST; },
  });
  assert.equal((await run()).action, "waiver_written");
  assert.deepEqual(reads, [["pre_approval_gate", SOURCE]]);
  assert.equal(edits.length, 1);
});

test("a converged source ledger with a stale or missing digest still refuses", async () => {
  const over = { fetchDraftGateEvidence: async () => converged };
  await assertRefusal({ ...over, readRecordedSpecDigest: async () => "sha256:edited-after-the-round" }, "spec_digest_mismatch");
  const unrecorded = await assertRefusal({ ...over, readRecordedSpecDigest: async () => null }, "spec_digest_unrecorded");
  assert.match(JSON.stringify(unrecorded), /aaaaaaa/);
  await assertRefusal({
    fetchDraftGateEvidence: async () => ({ currentHeadClean: true, draftGateMarker: { headSha: HEAD, convergedFromHeadSha: "abc1234" } }),
    readRecordedSpecDigest: async ({ headSha }) => (/^[0-9a-f]{40}$/.test(headSha) ? DIGEST : null),
  }, "spec_digest_unrecorded");
});

test("the default reader fails closed on a source ledger modified after it was sealed", async () => {
  const repoRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "waive-seal-")));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repoRoot });
    const ledgerPath = buildLogPath({ repo: "o/n", pr: 9, gate: "draft_gate", headSha: SOURCE, tmpRoot: path.join(repoRoot, "tmp") });
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const ledger = JSON.stringify({ specAuthority: { specDigest: DIGEST } });
    await writeSealed(ledgerPath, ledger);
    const { deps } = harness({ fetchDraftGateEvidence: async () => converged });
    delete deps.readRecordedSpecDigest;
    const run = () => waiveAdrTripwire(OPTIONS, { ...deps, repoRoot });
    assert.equal((await run()).action, "waiver_written");
    writeFileSync(ledgerPath, ledger.replace(DIGEST, "sha256:forged"));
    assert.equal((await run()).reason, "spec_digest_unrecorded");
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

for (const [body, issues] of [
  ["Refs o/n#7, #8\n", [7, 8]],
  ["Refs #7, o/n#8\n", [7, 8]],
  ["Refs #7, o/n#8 and #9\n", [7, 8, 9]],
]) {
  test(`a mixed-qualifier Refs list ${JSON.stringify(body)} counts each same-repo entry`, async () => {
    const result = await assertRefusal({ fetchPr: refsPr(body) }, "ambiguous_refs_tracker_issue");
    assert.deepEqual(result.issues, issues);
  });
}

test("a cross-repo entry inside a Refs list does not count as this repo's issue", async () => {
  const fetched = [];
  const { run } = harness({
    fetchPr: refsPr("Refs x/y#5, #7\n"),
    fetchIssueBody: async ({ issue }) => { fetched.push(issue); return ISSUE_BODY; },
  });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fetched, [7]);
});

test("keeps the spike marker as the last non-empty body line when writing the waiver", async () => {
  const marker = "<!-- dev-loops:spike-pr no-merge -->";
  const body = `Summary.\n\nCloses #7\n\n${marker}\n`;
  const { edits, run } = harness({
    fetchPr: async () => ({ body, headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: { nodes: [{ number: 7 }] } }),
  });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(edits[0].opts.body, `Summary.\n\nCloses #7\n\n${result.line}\n\n${marker}\n`);
  assert.equal(hasSpikePrMarker(edits[0].opts.body), true);
});

const OTHER = "skills/docs/other-contract.md";
const otherTrigger = { evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: OTHER }] }) };

test("--check on the passing harness returns the real run's line and makes no edit", async () => {
  const realResult = await harness().run();
  const { edits, deps } = harness();
  const result = await waiveAdrTripwire({ ...OPTIONS, check: true }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.action, "waiver_would_be_written");
  assert.equal(result.line, realResult.line);
  assert.deepEqual({ ...result, action: "waiver_written" }, realResult);
  assert.equal(edits.length, 0);
});

const CHECK_REFUSALS = {
  no_standing_authorization: { readStandingAuthorization: () => ({ inForce: false, state: "missing", detail: "none" }) },
  base_fetch_failed: { fetchBaseBranch: () => { throw new Error("offline"); } },
  contract_doc_not_in_matrix: otherTrigger,
  spec_digest_mismatch: { readRecordedSpecDigest: async () => "sha256:stale" },
  waiver_ineffective: { evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: CONTRACT }] }) },
};
for (const [reason, over] of Object.entries(CHECK_REFUSALS)) {
  test(`--check returns the real run's ${reason} refusal and makes no edit`, async () => {
    const real = await assertRefusal(over, reason);
    const { edits, deps } = harness(over);
    const result = await waiveAdrTripwire({ ...OPTIONS, check: true }, deps);
    assert.deepEqual(result, real);
    assert.equal(edits.length, 0);
  });
}

test("the contract_doc_not_in_matrix refusal names the tolerated insertion; detail and missing are unchanged", async () => {
  const result = await assertRefusal(otherTrigger, "contract_doc_not_in_matrix");
  assert.ok(result.recovery.includes(`(see \`${OTHER}\`)`), result.recovery);
  assert.match(result.recovery, /spec_digest_mismatch/u);
  assert.match(result.recovery, /pr waive-adr-tripwire --repo o\/n --pr 9 --check/u);
  assert.equal(result.detail, `contract doc(s) not named as a backticked path in a row of issue #7's AC / DoD matrix: ${OTHER}`);
  assert.deepEqual(result.missing, [OTHER]);
});

test("the spec_digest_mismatch refusal names the tolerated edit for an edit beyond the tolerance and for no prior revision", async () => {
  const beyond = ISSUE_BODY.replace("Nothing else changes.", "Something else.");
  const beyondCase = { readRecordedSpecDigest: async () => PRIOR_DIGEST, fetchIssueBody: async () => beyond, fetchIssueBodyHistory: async () => [PRIOR_BODY] };
  const beyondResult = await assertRefusal(beyondCase, "spec_digest_mismatch");
  assert.match(beyondResult.recovery, /^restore every other spec string to the revision the gate recorded, keeping only an addition of the form/u);
  assert.ok(beyondResult.recovery.includes(`(see \`${CONTRACT}\`)`), beyondResult.recovery);
  const noPrior = await assertRefusal(historyOf(), "spec_digest_mismatch");
  assert.match(noPrior.recovery, /^no prior revision of the spec has the recorded digest/u);
  assert.match(noPrior.recovery, /tolerated edit cannot clear this/u);
  assert.ok(noPrior.recovery.includes(`(see \`${CONTRACT}\`)`), noPrior.recovery);
  for (const result of [beyondResult, noPrior]) {
    assert.match(result.recovery, /loop gate-coordination --repo o\/n --pr 9/u);
    assert.match(result.detail, /^the draft_gate recorded specDigest /u);
  }
});

test("the edit_goes_beyond recovery names every trigger path", async () => {
  const second = "skills/docs/second-contract.md";
  const withSecond = ISSUE_BODY.replace("carries the rule text.", `carries the rule text, as does \`${second}\`.`);
  const priorWithSecond = withSecond.replace(`\`${CONTRACT}\` carries`, "carries").replace(`\`${second}\``, "the second doc");
  const result = await assertRefusal({
    evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: CONTRACT }, { type: "contract-doc", path: second }] }),
    readRecordedSpecDigest: async () => computeSpecDigest(requireSpecFromBody(priorWithSecond)),
    fetchIssueBody: async () => withSecond.replace("Nothing else changes.", "Something else."),
    fetchIssueBodyHistory: async () => [priorWithSecond],
  }, "spec_digest_mismatch");
  for (const path of [CONTRACT, second]) assert.ok(result.recovery.includes(`one per path in `) && result.recovery.split("one per path in ")[1].includes(path), result.recovery);
});

test("a stale pre_approval_gate digest names an operator action for a fresh pre_approval_gate round, not gate-coordination", async () => {
  const result = await assertRefusal({ ...historyOf(), fetchDraftGateEvidence: async () => ({ preApprovalCurrentHeadClean: true }) }, "spec_digest_mismatch");
  assert.match(result.detail, /^the pre_approval_gate recorded specDigest /u);
  assert.ok(result.recovery.includes(`operator: request a fresh pre_approval_gate round at head ${HEAD.slice(0, 7)}`), result.recovery);
  assert.ok(!result.recovery.includes("gate-coordination"), result.recovery);
});

test("a stale draft_gate digest on a ready PR names an operator action, not gate-coordination", async () => {
  const result = await assertRefusal({
    ...historyOf(),
    fetchPr: async () => ({ body: PR_BODY, headRefOid: HEAD, baseRefName: "main", isDraft: false, closingIssuesReferences: { nodes: [{ number: 7 }] } }),
  }, "spec_digest_mismatch");
  assert.ok(result.recovery.includes(`operator: request a fresh pre_approval_gate round at head ${HEAD.slice(0, 7)}`), result.recovery);
  assert.ok(!result.recovery.includes("gate-coordination"), result.recovery);
});

test("the contract_doc_not_in_matrix recovery covers every missing path", async () => {
  const second = "skills/docs/second-contract.md";
  const result = await assertRefusal({ evaluateAdrTripwire: async () => ({ outcome: "block", triggers: [{ type: "contract-doc", path: OTHER }, { type: "contract-doc", path: second }] }) }, "contract_doc_not_in_matrix");
  assert.deepEqual(result.missing, [OTHER, second]);
  assert.ok(result.recovery.includes(`(see \`${OTHER}\`)`), result.recovery);
  assert.ok(result.recovery.includes(`for each path in ${OTHER}, ${second}`), result.recovery);
});

test("a failed history read keeps the spec_digest_mismatch refusal without a recovery", async () => {
  const result = await assertRefusal({ ...historyOf(PRIOR_BODY), fetchIssueBodyHistory: async () => { throw new Error("graphql failed"); } }, "spec_digest_mismatch");
  assert.equal(result.recovery, undefined);
});

test("CLI --check: parses the flag, prints success on stdout with exit 0, and lists the flag in --help", async () => {
  assert.equal(parseWaiveAdrTripwireCliArgs(["--repo", "o/n", "--pr", "9", "--check"]).check, true);
  assert.equal(parseWaiveAdrTripwireCliArgs(["--repo", "o/n", "--pr", "9"]).check, false);
  const { edits, deps } = harness();
  const stdout = captureStream();
  const stderr = captureStream();
  assert.equal(await runCli(["--repo", "o/n", "--pr", "9", "--check"], { stdout, stderr, ...deps }), 0);
  assert.equal(JSON.parse(stdout.get()).action, "waiver_would_be_written");
  assert.equal(stderr.get(), "");
  assert.equal(edits.length, 0);
  const refusedOut = captureStream();
  const refusedErr = captureStream();
  assert.equal(await runCli(["--repo", "o/n", "--pr", "9", "--check"], { stdout: refusedOut, stderr: refusedErr, ...harness(otherTrigger).deps }), 1);
  assert.equal(JSON.parse(refusedErr.get()).reason, "contract_doc_not_in_matrix");
  assert.equal(refusedOut.get(), "");
  const help = captureStream();
  assert.equal(await runCli(["--help"], { stdout: help, stderr: captureStream() }), 0);
  assert.match(help.get(), /--check/u);
  assert.match(help.get(), /waiver_would_be_written/u);
});

