import assert from "node:assert/strict";
import { test } from "bun:test";

import { resolvePriorities } from "../src/config/config.mjs";
import { detectSpecChangedSinceGrill } from "../src/loop/refinement-grill-state.mjs";
import { buildStartConfirmationMarker, buildTriageMarker, decideTriageEligibility, findTriageVerdict, hasStartConfirmation, parseTriageComments, parseTriageVerdict, parseIssueDraft, renderDraftsFile } from "../src/loop/issue-triage.mjs";

test("a draft title holds at most 256 code points, and an emoji counts once", () => {
  const parse = (title) => parseIssueDraft(JSON.stringify({ title, body: "b" }));
  for (const title of ["a".repeat(256), "\u{1F600}".repeat(256), ` ${"a".repeat(256)} `]) assert.equal([...parse(title).title].length, 256);
  assert.throws(() => parse("a".repeat(257)), /at most 256 characters/);
});

test("a draft body holds at most 65536 code points", () => {
  const parse = (body) => parseIssueDraft(JSON.stringify({ title: "t", body }));
  for (const body of ["b".repeat(65_536), "\u{1F600}".repeat(65_536)]) assert.equal(parse(body).body, body);
  assert.throws(() => parse("b".repeat(65_537)), /at most 65536 characters/);
});

const verdict = (decision, level) => ({ decision, level, execution: "j1-aa", reason: "r" });
const DEFAULTS = resolvePriorities(undefined);
const EMPTY = resolvePriorities({});
const PARTIAL = resolvePriorities({ P0: "sev:blocker" });

const CASES = [
  ["no label, no verdict", { verdict: null }, "triage_needed"],
  ["a labeled issue without a verdict", { labels: ["prio:1"], verdict: null }, "triage_needed"],
  ["a P3 label without a verdict", { labels: ["prio:3"], verdict: null }, "priority_p3"],
  ["a P3 label beside a P1 verdict", { labels: ["prio:3"], verdict: verdict("accept", "P1") }, "priority_p3"],
  ["a P3 label beside a P1 label", { labels: ["prio:1", "PRIO:3"], verdict: verdict("accept", "P1") }, "priority_p3"],
  ["a P3 verdict beside a P1 label", { labels: ["prio:1"], verdict: verdict("accept", "P3") }, "priority_p3"],
  ["a refused P3 verdict", { verdict: verdict("refuse", "P3") }, "priority_p3"],
  ["a refuse verdict", { verdict: verdict("refuse", null) }, "triage_refused"],
  ["a duplicate verdict", { verdict: verdict("duplicate", "P1") }, "triage_refused"],
  ["an accepted P2", { verdict: verdict("accept", "P2") }, "eligible"],
  ["an accepted P0 without a label", { verdict: verdict("accept", "P0") }, "eligible"],
  ["absent priorities key: default label", { labels: ["prio:3"], verdict: verdict("accept", "P2"), priorities: DEFAULTS }, "priority_p3"],
  ["empty priorities map: the label has no level", { labels: ["prio:3"], verdict: verdict("accept", "P2"), priorities: EMPTY }, "eligible"],
  ["empty priorities map: an unmapped P3 verdict still counts", { verdict: verdict("accept", "P3"), priorities: EMPTY }, "priority_p3"],
  ["partial priorities map: an unmapped P3 verdict still counts", { labels: ["prio:3"], verdict: verdict("accept", "P3"), priorities: PARTIAL }, "priority_p3"],
  ["partial priorities map: a default label has no level", { labels: ["prio:3"], verdict: verdict("accept", "P2"), priorities: PARTIAL }, "eligible"],
];

for (const [name, facts, answer] of CASES) {
  test(`eligibility: ${name} gives ${answer}`, () => {
    assert.equal(decideTriageEligibility({ priorities: DEFAULTS, ...facts }).answer, answer);
  });
}

const comment = (body, { createdAt = "2027-01-01T00:00:00Z", authorAssociation = "OWNER", login = "o" } = {}) => ({ body, createdAt, authorAssociation, author: { login } });
const marked = (decision, level, execution = "j1-aa", issue = 7) => `${buildTriageMarker({ issue, decision, level, execution })}\n## Triage verdict\n\nReason: because\n`;

test("a recorded verdict reads back from its first line", () => {
  assert.deepEqual(parseTriageVerdict(marked("accept", "P2"), 7), { decision: "accept", level: "P2", execution: "j1-aa", reason: "because" });
  assert.deepEqual(parseTriageVerdict(marked("refuse", null), 7).level, null);
});

test("a marker of another issue, on a later line or accepting without a level is no verdict", () => {
  assert.equal(parseTriageVerdict(marked("accept", "P2", "j1-aa", 8), 7), null);
  assert.equal(parseTriageVerdict(`quoted\n${marked("accept", "P2")}`, 7), null);
  assert.equal(parseTriageVerdict(marked("accept", null), 7), null);
});

test("only a comment of a trusted author counts", () => {
  const untrusted = comment(marked("accept", "P1"), { authorAssociation: "NONE", login: "stranger" });
  assert.equal(findTriageVerdict([untrusted], 7), null);
  assert.equal(findTriageVerdict([{ ...untrusted, viewerDidAuthor: true }], 7).level, "P1");
});

for (const [__typename, level] of [["Bot", "P1"], ["User", undefined]]) {
  test(`a github-actions verdict with the type ${__typename} ${level ? "counts" : "does not count"}`, () => {
    const posted = { ...comment(marked("accept", "P1"), { authorAssociation: "NONE" }), author: { login: "github-actions", __typename } };
    assert.equal(findTriageVerdict([posted], 7)?.level, level);
  });
}

const page = (nodes, hasNextPage) => ({ data: { repository: { issue: { comments: { pageInfo: { hasNextPage }, nodes } } } } });

test("the comment read joins all pages and refuses an incomplete one", () => {
  assert.deepEqual(parseTriageComments([page([1], true), page([2], false)]), [1, 2]);
  for (const pages of [[], null, [page([1], true)], [{ data: { repository: { issue: null } } }]]) {
    assert.throws(() => parseTriageComments(pages), /incomplete read/);
  }
});

for (const [first, second] of [["P1", "P3"], ["P3", "P1"]]) {
  test(`the oldest of two verdicts counts (${first} before ${second}), whatever the read order`, () => {
    const older = comment(marked("accept", first), { createdAt: "2027-01-01T00:00:00Z" });
    const newer = comment(marked("accept", second, "j2-bb"), { createdAt: "2027-01-02T00:00:00Z" });
    assert.equal(findTriageVerdict([newer, older], 7).level, first);
    assert.equal(findTriageVerdict([older, newer], 7).level, first);
  });
}

for (const [name, facts] of [
  ["priority_p3 by label", { labels: ["prio:3"], verdict: verdict("accept", "P1") }],
  ["priority_p3 by verdict", { verdict: verdict("accept", "P3") }],
  ["triage_needed", { verdict: null }],
  ["triage_refused by refusal", { verdict: verdict("refuse", null) }],
  ["triage_refused by duplicate", { verdict: verdict("duplicate", null) }],
]) {
  test(`eligibility: a start confirmation passes ${name}`, () => {
    assert.equal(decideTriageEligibility({ priorities: DEFAULTS, ...facts, confirmed: true }).answer, "eligible");
  });
}

const confirmation = (issue = 7) => `${buildStartConfirmationMarker(issue)}\nOperator confirmation to start this issue.\n`;

test("a start confirmation counts only as the first line of a trusted comment of this issue", () => {
  assert.equal(hasStartConfirmation([comment(confirmation())], 7), true);
  for (const other of [
    comment(confirmation(8)),
    comment(confirmation(70)),
    comment(`quoted\n${confirmation()}`),
    comment(`> ${confirmation()}`),
    comment(confirmation(), { authorAssociation: "NONE", login: "stranger" }),
  ]) assert.equal(hasStartConfirmation([other], 7), false, other.body);
});

test("a start confirmation after the grill results comment leaves the grill current", () => {
  const results = { body: "## 🔬 Grill / refinement results\n\ncomments-through: none\n", createdAt: "2027-01-01T00:00:00Z" };
  assert.equal(detectSpecChangedSinceGrill({ comments: [results, { body: confirmation(), createdAt: "2027-01-01T01:00:00Z" }] }), false);
});

test("a verdict comment after the grill results comment leaves the grill current", () => {
  const results = { body: "## 🔬 Grill / refinement results\n\ncomments-through: none\n", createdAt: "2027-01-01T00:00:00Z" };
  const later = { body: marked("accept", "P2"), createdAt: "2027-01-01T01:00:00Z" };
  assert.equal(detectSpecChangedSinceGrill({ comments: [results, later] }), false);
});

const render = (over) => renderDraftsFile({ repo: "o/n", basis: "finding", drafts: [{ title: "T", body: "b", level: "P2", milestone: null, ...over }] });

test("the drafts file quotes every body line, also behind a lone CR", () => {
  const rendered = render({ body: "a\r## Draft 2\r\nTitle: x\nend" });
  assert.equal(rendered.includes("\r"), false);
  assert.ok(rendered.includes("> a\n> ## Draft 2\n> Title: x\n> end\n"));
});

test("the drafts file renders no milestone distinctly from a milestone named none", () => {
  assert.match(render({}), /^Milestone: none$/m);
  assert.match(render({ milestone: "none" }), /^Milestone: "none"$/m);
});
