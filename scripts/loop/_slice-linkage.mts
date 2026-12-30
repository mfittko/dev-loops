// SPEC-SLICE-PR-KEEPS-CLOSING-REF: the slice-PR linkage rule, shared by the spec context, the judge work order and the judge pass.
import { resolvePrDescriptionSpec } from "@dev-loops/core/loop/spec-authority";
import { stripFencesAndCodeSpans } from "@dev-loops/core/loop/issue-refinement-artifact";
import { extractSliceRef } from "@dev-loops/core/github/closing-ref-guard";

export const SLICE_LINKAGE_RULE_ID = "SPEC-SLICE-PR-KEEPS-CLOSING-REF";
export const SLICE_LINKAGE_SENTENCE = `${SLICE_LINKAGE_RULE_ID}: a slice PR that closes its issue keeps its closing reference (Closes #N) and its Non-goals reopen line; changing Closes to Refs is never a judge remedy, because the swap goes through the operator. A slice PR links with the line Refs #<n> [slice: <id>] and has spec authority through the linked issue, or it keeps Closes #N with a Non-goals reopen line. A Refs #<n> line without the slice line has no spec authority.`;

// A Non-goals entry that says an issue is reopened marks a slice PR: a reopen inflection and an issue number (#N, issue N or a bare number of 3+ digits) on one line.
// A negated reopen ("Do not reopen ...") and a bare number after "ADR" are not reopen lines.
const reopenLines = (nonGoals: unknown) => (Array.isArray(nonGoals) ? nonGoals : []).map(String).filter((text) => /\bre-?open(?:s|ed|ing)?\b/i.test(text) && !/\b(?:do\s+not|don't|never|not|cannot|can't)\s+re-?open/i.test(text) && /#\d+|\bissues?\s+\d+|(?<!\bADR\s)\b\d{3,}\b/i.test(text));
export const hasReopenLine = (nonGoals: unknown) => reopenLines(nonGoals).length > 0;
// The issue numbers the reopen lines name.
export const reopenIssueNumbers = (nonGoals: unknown) => [...new Set(reopenLines(nonGoals).flatMap((text) => [...text.matchAll(/#(\d+)|\bissues?\s+(\d+)|(?<!\bADR\s)\b(\d{3,})\b/gi)].map((m) => Number(m[1] ?? m[2] ?? m[3]))))];

// The Non-goals of a PR body; the reopen line lives there when the spec comes from the linked issue.
const prBodyNonGoals = (body: unknown) => resolvePrDescriptionSpec(String(body ?? "")).spec?.nonGoals;
// True when a Non-goals reopen line of the PR body names `issue`: the PR is a non-last slice of it. The gate release and merge-pr share this test (ADR 4122).
export const prBodyReopensIssue = (body: unknown, issue: number) => reopenIssueNumbers(prBodyNonGoals(body)).includes(issue);

const KW = String.raw`(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)`;
// An issue reference: N, #N, owner/repo#N or an issue URL; the number is capture group 1 of its pattern.
const REF = String.raw`(?:https?://github\.com/[\w.-]+/[\w.-]+/issues/|[\w.-]+/[\w.-]+#|#)?(\d+)\b`;
// The distinct issue numbers a PR body closes (Closes #N, owner/repo#N or an issue URL).
const BODY_CLOSING = new RegExp(String.raw`\b${KW}\s*:?\s+(?:https?://github\.com/([\w.-]+/[\w.-]+)/issues/|([\w.-]+/[\w.-]+)#|#)(\d+)\b`, "gi");
// The distinct closing references of a PR body as { repo, number }; repo is "" for a bare #N and for a reference to `ownRepo`, so those count as one local reference.
export const closingRefs = (body: unknown, ownRepo: unknown) => {
  const own = String(ownRepo ?? "").toLowerCase();
  const refs = new Map<string, { repo: string; number: number }>();
  for (const m of stripFencesAndCodeSpans(String(body ?? "")).matchAll(BODY_CLOSING)) {
    const named = (m[1] ?? m[2] ?? "").toLowerCase();
    const repo = named === own ? "" : named;
    refs.set(`${repo}#${Number(m[3])}`, { repo, number: Number(m[3]) });
  }
  return [...refs.values()];
};
// The gate deferral release (ADR 3892): each closing reference to `issue` in `ownRepo` outside fences and code spans becomes `Refs #<issue>`, and a body with no `Refs #<issue> [slice: <id>]` line gains `Refs #<issue> [slice: pr-<pr>]` as its last line.
// Every other byte of the body stays as it was.
export function releaseClosingRefs(body: string, { ownRepo, issue, pr }: { ownRepo: string; issue: number; pr: number | string }) {
  const hits: string[] = [];
  // Each match becomes a private-use token, so the fence and code-span strip shows which matches sit outside code.
  const marked = body.replace(BODY_CLOSING, (match: string, urlRepo: string | undefined, qualifiedRepo: string | undefined, number: string) => {
    const named = (urlRepo ?? qualifiedRepo ?? "").toLowerCase();
    if (Number(number) !== issue || (named !== "" && named !== String(ownRepo).toLowerCase())) return match;
    hits.push(match);
    return `${hits.length - 1}`;
  });
  const live = new Set([...stripFencesAndCodeSpans(marked).matchAll(/(\d+)/g)].map((token) => Number(token[1])));
  const released = marked.replace(/(\d+)/g, (match: string, index: string) => (live.has(Number(index)) ? `Refs #${issue}` : (hits[Number(index)] ?? match)));
  const slice = extractSliceRef(released);
  if (slice?.issue === issue && slice!.keyword === "Refs") return released; // cast: an equal issue implies a slice line.
  const line = `Refs #${issue} [slice: pr-${pr}]`;
  const trimmed = released.trimEnd();
  return trimmed === "" ? line : `${trimmed}\n\n${line}`;
}
// The reopened issue the slice PR closes: armed only when the PR body holds exactly one distinct closing reference, it is local, and it names an issue a Non-goals reopen line (spec or PR body) names; [] otherwise.
export const sliceLinkageIssues = (specNonGoals: unknown, prBody: unknown, ownRepo: unknown) => {
  const closing = closingRefs(prBody, ownRepo);
  const [only] = closing;
  return closing.length === 1 && only!.repo === "" && reopenIssueNumbers([...(Array.isArray(specNonGoals) ? specNonGoals : []), ...(prBodyNonGoals(prBody) ?? [])]).includes(only!.number) ? [only!.number] : []; // cast: one reference exists.
};

const CLOSING = String.raw`\b${KW}\b(?:\s+${REF})?`;
const OPT_REF = String.raw`(?:\s+${REF})?`;
// Closes [N], then a swap connector, then Refs [N]: the numbers (groups 1 and 2) must be equal, both absent counts as equal.
const CLOSING_THEN_REFS = new RegExp(String.raw`${CLOSING}[^\n]*?(?:\bwith\b|\bto\b|\bby\b|\bfor\b|\bbecomes?\b|\binto\b|->|→)[^\n]*?\brefs?\b${OPT_REF}`, "gi");
// Refs [N] instead of Closes [N]: group 1 is the Refs number, group 2 the Closes number.
const REFS_INSTEAD_OF_CLOSING = new RegExp(String.raw`\brefs?\b${OPT_REF}[^\n]*?(?:\binstead\s+of\b|\brather\s+than\b|,\s*not\b)[^\n]*?${CLOSING}`, "gi");
// A present-tense or imperative removal verb on a closing reference; past tense and gerunds narrate and do not remedy.
const REMOVES_CLOSING = new RegExp(String.raw`\b(?:remov(?:e|es)|drops?|delet(?:e|es)|strips?)\s+(?:the\s+(?:closing\s+(?:reference|keyword)|line)\s+|the\s+)?${KW}\b${OPT_REF}`, "gi");
// A number-less swap counts only in the PR reference forms (Closes/Fixes/Resolves and Refs, capitalized); "Resolve the path relative to the base ref" is a code fix.
const PR_KEYWORD = /\b(?:Closes|Fixes|Resolves)\b/;
// A swap with one numbered side counts; with both sides numbered the numbers must be equal.
const SAME_NUMBER = (m: RegExpMatchArray) => (m[1] === undefined || m[2] === undefined || m[1] === m[2]) && ((m[1] ?? m[2]) !== undefined || (PR_KEYWORD.test(m[0]) && /\bRefs\b/.test(m[0])));

// A negation that directly governs the remedy verb ("Do not change Closes to Refs") or a keep that directly governs the closing reference ("Keep Closes 10") ends the prefix.
// An unrelated keep or negation earlier in the clause ("Never mind the nit, change ...", "To keep the parent open, replace ...") does not.
const VERB = String.raw`(?:remove|drop|delete|strip|change|replace|swap|switch|convert|use|write|put|turn|rewrite)`;
const GOVERNED = new RegExp(String.raw`(?:\b(?:do\s+not|don't|never|must\s+not|should\s+not|shouldn't)\s+(?:${VERB}\s+)?(?:the\s+)?|\bkeep\s+(?:the\s+)?)$`, "i");

// True when the judged remedy (judgeFix only, never the reviewer recommendation) removes a closing reference.
// `issues` is required: a removal that names another issue number is not coerced; a number-less removal is.
export const removesClosingRef = (finding: { judgeFix?: unknown } | null | undefined, issues: readonly number[]) => {
  if (typeof finding?.judgeFix !== "string") return false;
  // A clause whose remedy is directly negated ("Do not remove the Closes line") restates the rule and is skipped.
  // A keep or negation after the remedy is its reason ("Replace Closes with Refs to keep the parent open") and does not skip it.
  return finding.judgeFix.replace(/[`*"]|(?<!\w)'|'(?!\w)/g, "").split(/[;\n]|\.(?:\s|$)/).some((clause) => ([
    [CLOSING_THEN_REFS, SAME_NUMBER], [REFS_INSTEAD_OF_CLOSING, SAME_NUMBER], [REMOVES_CLOSING, (m: RegExpMatchArray) => m[1] !== undefined || PR_KEYWORD.test(m[0])],
  ] as [RegExp, (m: RegExpMatchArray) => boolean][]).some(([re, accepts]) => [...clause.matchAll(re)].some((m) => accepts(m) && ((m[1] ?? m[2]) === undefined || issues.includes(Number(m[1] ?? m[2]))) && !GOVERNED.test(clause.slice(0, m.index))))); // cast: each row is a pattern and its accept test.
};

// Coerce an act finding whose judged remedy removes the PR's only closing reference to the reopened issue to reject; returns the number coerced.
// The caller passes the pinned judge work order's sliceLinkageIssues; an empty list leaves the coercion unarmed.
export function rejectClosingRefRemoval(enriched: any[], issues: readonly number[] | null | undefined) {
  if (!Array.isArray(issues) || issues.length === 0) return 0;
  let coerced = 0;
  for (const f of enriched) {
    if (f.judgeDisposition !== "act" || !removesClosingRef(f, issues)) continue;
    f.judgeDisposition = "reject";
    f.judgeReason = [`closing_ref_kept: the remedy removes the PR's only closing reference to the issue a Non-goals reopen line names.`, f.judgeReason].filter(Boolean).join(" ");
    coerced += 1;
  }
  return coerced;
}
