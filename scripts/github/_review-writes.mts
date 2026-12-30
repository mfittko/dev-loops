/**
 * The writes of a gate round: create, submit and discard a review, the text rules and diff positions of that review,
 * and the deferral comment of the round's deferred findings.
 */
import { DRAFT_VERDICT_PREFIX } from "@dev-loops/core/loop/reviewer-loop-state";
import { commentIssue as coreCommentIssue, keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { detectClosingKeyword } from "@dev-loops/core/github/closing-ref-guard";
import { closingRefs, prBodyReopensIssue, releaseClosingRefs } from "../loop/_slice-linkage.mts";
import { writePrEdit } from "./_pr-body-write.mts";
import { SEVERITY_ORDER, baseAngleName, hasLocatableShape, normalizeSeverity, resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { assertGhSuccess, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseJsonText } from "../_core-helpers.mts";
import { loadKnownRuleIds } from "../lib/known-rule-ids.mts";
import { flattenPaginatedSlurp, ghJson } from "@dev-loops/core/github/gh";
import { listIssueComments, prReviewsApiArgs } from "@dev-loops/core/github/pr-reads";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { BALANCED_CODE_SPAN_RE } from "./_gate-finding-text.mts";
import { REVIEW_DETAILS_OPEN, unwrapReviewDetails } from "./_verdict-body.mts";
import { DEFERRED_SUMMARY_MARKER, LISTED_FINGERPRINT_RE, buildDeferredFindingsComment, isDeferralCommentFromPr, resolveTrustedEvidencePredicate } from "./_finding-markers.mts";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";

type Gh = { env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: typeof defaultRunChild };
type RunRuntime = { env: NodeJS.ProcessEnv; ghCommand: string; run: typeof defaultRunChild };
type Target = { repo: string; pr: number };
type ReviewTarget = Target & { reviewId: number | string };
type AllowedRefs = Parameters<typeof guardCommentBodyNoIssuePrIds>[1] extends { allowedRefs?: infer R } | undefined ? R : never;
export type DeferredEntry = { fingerprint: string; severity: string; angle: string; summary: string };

// ---------------------------------------------------------------------------
// Deferral comment target for deferred findings (GATE-EXEC-DEFERRAL-RECORD)
// ---------------------------------------------------------------------------
//
// A judge `defer` disposition (judge-pass.mjs's relevance defer) is recorded as ONE
// batched comment per tool run on the linked spec issue (the configured
// tracker is GitHub and the PR has exactly one closing issue reference). A PR
// target posts no comment (with no closing reference, a lone `Refs #N [slice: <id>]` line names issue N): a folded deferral is recorded by its Details marker, one without a thread by its visible body entry, a stamped
// thread by its thread marker (issue=<pr>) plus resolving reply. No tool creates an
// issue here.

/**
 * Resolve the comment target for a round's deferred findings. The target is
 * the PR's linked spec issue when `trackerProvider` is `github` and the PR has
 * exactly one closing issue reference in this repo; otherwise it is the PR
 * itself (more than one, a cross-repo reference, or a tracker other than
 * GitHub). With no closing reference, a lone `Refs #N [slice: <id>]` line
 * names issue N. Never creates anything. Returns `{ target, fromClosing }`:
 * the target number and whether it came from the closing relationship.
 */
export async function resolveDeferralCommentTarget(
  { repo, pr, trackerProvider = "github" }: Target & { trackerProvider?: string },
  { env = process.env, ghCommand = "gh", run = defaultRunChild }: Partial<RunRuntime> = {},
) {
  const prTarget = { target: pr, fromClosing: false };
  if (trackerProvider !== "github") return prTarget;
  const view = await ghJson(
    ["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--json", "body"],
    { env, ghCommand, runChild: run },
  );
  const refs: any[] = Array.isArray(view?.closingIssuesReferences) ? view.closingIssuesReferences : [];
  // No closing relationship: a lone `Refs #N [slice: <id>]` line names issue N (the ADR 3893 selector).
  if (refs.length === 0) return { target: (selectPrClosingIssue({ body: view?.body } as Parameters<typeof selectPrClosingIssue>[0]) ?? pr) as number, fromClosing: false };
  if (refs.length !== 1) return prTarget;
  const [ref] = refs;
  const owner = ref?.repository?.owner?.login;
  const name = ref?.repository?.name;
  // A reference with no repository data is treated as foreign (fail closed to the PR).
  const sameRepo = Boolean(owner && name) && `${owner}/${name}`.toLowerCase() === repo.toLowerCase();
  return sameRepo && Number.isInteger(ref?.number) && ref.number > 0 ? { target: ref.number as number, fromClosing: true } : prTarget;
}

const releaseRecovery = (issue: number, bodyCloses: boolean) => (bodyCloses
  ? `edit the PR body with scripts/github/edit-pr.mjs so it holds one "Refs #${issue} [slice: <id>]" line and no closing keyword, then run the same gate command again`
  : `remove the manual issue link from the PR, then run the same gate command again`);

/**
 * Release the PR's closing reference to the deferral target (ADR 3892; a last slice keeps it, ADR 4122): rewrite the body read just now so it no
 * longer closes `issue`, then reread GitHub's closing relationship. Returns `closingRelationship`
 * `{ issue, released, reason, recovery }`; it writes nothing when the rewritten body would not resolve to `issue`
 * through the selectPrClosingIssue rule.
 */
async function releaseDeferralClosingRef({ repo, pr, issue }: Target & { issue: number }, { env, ghCommand, run }: RunRuntime) {
  const read = () => ghJson(["pr", "view", String(pr), "--repo", repo, "--json", "closingIssuesReferences", "--json", "body"], { env, ghCommand, runChild: run });
  const before = await read();
  if (typeof before?.body !== "string") {
    return { issue, released: false, reason: `the PR body could not be read for pull request ${pr}`, recovery: releaseRecovery(issue, true) };
  }
  const body: string = before.body;
  // ADR 4122: a PR with no Non-goals reopen line naming the issue is its last slice; it keeps its closing reference and merge-pr records the deferred findings on the release issue.
  if (!prBodyReopensIssue(body, issue)) {
    return { issue, released: false, reason: `the PR is the last slice of issue ${issue} (no Non-goals reopen line names it), so it keeps its closing reference; merge-pr records the deferred findings on the milestone's release issue`, recovery: null };
  }
  const next: string = releaseClosingRefs(body, { ownRepo: repo, issue, pr });
  if (next !== body) {
    const left: Array<{ repo: string; number: number }> = closingRefs(next, repo);
    const keptKeyword = next.split("\n").find((line) => detectClosingKeyword(line))?.trim();
    if (left.length > 0 || detectClosingKeyword(next) || selectPrClosingIssue({ body: next } as Parameters<typeof selectPrClosingIssue>[0]) !== issue) {
      const reason = left.length > 0
        ? `the PR body keeps a closing reference that the release does not rewrite: ${left.map((ref) => `${ref.repo || repo}#${ref.number}`).join(", ")}`
        : detectClosingKeyword(next)
          ? `the PR body keeps a closing keyword: ${keptKeyword ?? "(see the PR body)"}`
          : `the PR body would not hold exactly one Refs slice line for issue ${issue}`;
      return { issue, released: false, reason, recovery: releaseRecovery(issue, true) };
    }
    try {
      await writePrEdit({ repo, pr, body: next, addAssignees: [], removeAssignees: [] }, { env, ghCommand, run, currentBody: body });
    } catch (error: any) {
      return { issue, released: false, reason: (error?.message ?? String(error)) as string, recovery: releaseRecovery(issue, true) };
    }
  }
  const after = await read();
  const linked = keepSameRepoClosingRefs(after, repo).closingIssuesReferences?.some((ref: any) => ref?.number === issue) === true;
  if (!linked) return { issue, released: true, reason: null, recovery: null };
  const bodyCloses = closingRefs(after?.body, repo).some((ref: { repo: string; number: number }) => ref.repo === "" && ref.number === issue);
  return {
    issue,
    released: false,
    reason: bodyCloses ? `the PR body closes issue ${issue}` : `issue ${issue} is still linked to the PR outside its body (a manual issue link, or GitHub has not updated the link yet)`,
    recovery: releaseRecovery(issue, bodyCloses),
  };
}

// The listed fingerprints plus whether a trusted deferral comment on the target names `pr` as its source
// (merge-pr's closing-ref refusal reads that source line, never another PR's comment).
async function fetchDeferralRecord(
  { repo, target, pr }: Target & { target: number },
  { env = process.env, ghCommand = "gh", run = defaultRunChild }: Partial<RunRuntime> = {},
) {
  const fingerprints = new Set<string>();
  let fromPr = false;
  const comments: any[] = await listIssueComments({ repo, pr: target }, { env, ghCommand, runChild: run } as Parameters<typeof listIssueComments>[1]);
  // ADR 0248: a marker comment from an untrusted author must not suppress a deferral
  // recording; dropping it can at worst list a duplicate entry.
  const isTrusted = await resolveTrustedEvidencePredicate(comments, { env, ghCommand, runChild: run });
  for (const comment of comments.filter(isTrusted)) {
    // Only a deferral comment (marker on its first line) counts; a bullet in any
    // other comment on a shared issue or PR must never suppress an entry.
    if (typeof comment?.body !== "string" || !comment.body.startsWith(DEFERRED_SUMMARY_MARKER)) continue;
    if (pr !== undefined && isDeferralCommentFromPr(comment.body, { repo, pr })) fromPr = true;
    for (const match of comment.body.matchAll(LISTED_FINGERPRINT_RE)) fingerprints.add(match[1]);
  }
  return { fingerprints, fromPr };
}

/**
 * Post a round's deferred findings as ONE batched comment on the linked spec
 * issue (resolveDeferralCommentTarget); a PR target posts nothing and every entry
 * counts as recorded: a stamped thread by its thread marker (`issue=<pr>`) and resolving reply, a folded
 * entry by its Details marker in the verdict body (a Deferred-group marker also carries `issue=<pr>`), a finding without a thread by its visible body entry and marker, so a caller's
 * `foldedFiled` counts those folded entries again on a rerun. Entries whose fingerprint the target
 * already lists are skipped; nothing is posted when none remain. Returns
 * `{ issueNumber, appendedFingerprints, closingRelationship? }` where `issueNumber` is the target's
 * number (an issue or the PR). A target that came from the closing relationship is released after the
 * comment only when a Non-goals reopen line in the PR body names it: the PR body then stops closing it and `closingRelationship`
 * reports the reread (ADR 3892). Otherwise the PR keeps its closing reference and `closingRelationship` reports released false
 * with the last-slice reason (ADR 4122). Dependencies are injectable for tests;
 * `commentIssue` defaults to the sanctioned core wrapper, never a raw `gh`.
 */
export async function commentDeferredFindings(
  { repo, pr, entries, trackerProvider = "github" }: Target & { entries: DeferredEntry[]; trackerProvider?: string },
  { env = process.env, ghCommand = "gh", run = defaultRunChild, commentIssue = coreCommentIssue }: Partial<RunRuntime> & { commentIssue?: (...args: any[]) => Promise<unknown> } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("commentDeferredFindings: entries must be a non-empty array");
  }
  const { target, fromClosing } = await resolveDeferralCommentTarget({ repo, pr, trackerProvider }, { env, ghCommand, run });
  // A PR target needs no comment: a stamped thread is recorded by its thread marker (issue=<pr>)
  // and resolving reply, a finding without a thread by its body entry (folded or visible), so every entry counts as recorded.
  if (target === pr) {
    return { issueNumber: target, appendedFingerprints: new Set(entries.map((entry) => entry.fingerprint)) };
  }
  const { fingerprints: listed, fromPr } = await fetchDeferralRecord({ repo, target, pr }, { env, ghCommand, run });
  const fresh = entries.filter((entry) => !listed.has(entry.fingerprint));
  // A closing target needs a durable record naming THIS PR before its closing reference goes: another PR's comment that
  // lists the same fingerprints does not satisfy merge-pr's source-line check, so a source-only comment (no bullets) is posted.
  if (fresh.length > 0 || (fromClosing && !fromPr)) {
    await commentIssue(
      { repo, issue: target, body: buildDeferredFindingsComment({ repo, pr, entries: fresh } as Parameters<typeof buildDeferredFindingsComment>[0]) },
      { env, ghCommand, run },
    );
  }
  const result: { issueNumber: number; appendedFingerprints: Set<string>; closingRelationship?: Awaited<ReturnType<typeof releaseDeferralClosingRef>> } = { issueNumber: target, appendedFingerprints: new Set(fresh.map((entry) => entry.fingerprint)) };
  // A slice-line target holds no closing reference to release.
  if (!fromClosing) return result;
  // The comment precedes the body write: the reread must list every fingerprint before the closing reference goes (ADR 3892).
  const { fingerprints: confirmed, fromPr: confirmedFromPr } = await fetchDeferralRecord({ repo, target, pr }, { env, ghCommand, run });
  const missing = entries.filter((entry) => !confirmed.has(entry.fingerprint));
  if (missing.length > 0 || !confirmedFromPr) {
    const gap = missing.length > 0 ? `does not list ${missing.map((entry) => entry.fingerprint).join(", ")}` : "does not name this PR as its source";
    throw new Error(`commentDeferredFindings: the deferral comment on issue ${target} ${gap}, so the PR body keeps its closing reference. Recovery: run the same gate command again.`);
  }
  result.closingRelationship = await releaseDeferralClosingRef({ repo, pr, issue: target }, { env, ghCommand, run });
  return result;
}

// ---------------------------------------------------------------------------
// Which findings of a review post inline and stay visible
// ---------------------------------------------------------------------------

// Fold a finding out of inline threads when its severity ranks below `floor`
// in SEVERITY_ORDER. An unknown severity or floor returns false (post inline):
// inline is the fail-safe surface — it creates a resolvable thread that blocks
// gate-close, never silently hidden.
//
// A `question` NEVER folds, at any floor: it stays visible so the operator sees it, and an accepted or
// unjudged one posts inline (a question never blocks; such a thread leaves through the deferral close).
// `question` sorts ABOVE `medium` in SEVERITY_ORDER, so the
// default floor already keeps it inline. The config floor enum is now constrained
// to <= `medium` (["medium","low","nit"]), so a config-driven floor can no longer
// even reach the case where a question would rank below it. This guard is
// defense-in-depth: it documents the invariant and holds even for a hand-passed
// floor value the config no longer permits (e.g. `"high"`), since isBelowInlineFloor
// is a pure function not bound to the schema.
export function isBelowInlineFloor(severity: string, floor: string) {
  const sev = normalizeSeverity(severity) as string;
  if (sev === "question") return false;
  const si = SEVERITY_ORDER.indexOf(sev);
  const fi = SEVERITY_ORDER.indexOf(normalizeSeverity(floor) as string);
  if (si === -1 || fi === -1) return false;
  return si > fi;
}

// Every content line after the marker is blockquoted: load-bearing. The
// evidence checker's marker parser strips markdown headers/bold but not a
// leading "> ", so no finding line can ever match its own line-start
// gate:/head sha:/verdict:/summary: field regex — these blocks share a body
// with the genuine verdict fields.
//
// A body-filed finding never gets a resolvable thread. Its marker carries
// disposition=deferred only when the judge disposed its cluster `defer`;
// severity and round never stamp it.
//
// The marker of such a finding (GATE-COMMENT-SINGLE-SURFACE) is buildNonLocatableFindingMarker in _verdict-body.mts.

// Verdict-body visibility (GATE-COMMENT-INLINE-SEVERITY-FLOOR): a finding the
// judge disposed `act`, a `question`, an unrecognized severity, one at a blocking severity, a deferred `medium`, or
// a rejected finding of a safety-floor angle, is always visible. A
// finding with no judge disposition keeps the severity rule: at or above the
// inline floor is visible. Every other finding folds into the Details block.
const SAFETY_FLOOR_ANGLES = ["threat-model", "renderer-security", "input-validation"];
export function isVisibleFinding(finding: any, { floor, blockingSeverities = [] }: { floor: string; blockingSeverities?: string[] }) {
  if (finding.judgeDisposition === "act") return true;
  const severity = normalizeSeverity(finding.severity) as string;
  // A question never folds (it stays visible; a judge-deferred one closes through the deferral close) and an unrecognized severity fails open.
  if (severity === "question" || !SEVERITY_ORDER.includes(severity)) return true;
  if (blockingSeverities.some((s) => normalizeSeverity(s) === severity)) return true;
  if (finding.judgeDisposition === "defer" && severity === "medium") return true;
  if (finding.judgeDisposition === "reject" && SAFETY_FLOOR_ANGLES.includes(baseAngleName(String(finding.angle ?? "")).toLowerCase())) return true;
  return !finding.judgeDisposition && !isBelowInlineFloor(finding.severity, floor);
}

// ---------------------------------------------------------------------------
// Out-of-diff detection (pulls/{n}/files patch walk)
// ---------------------------------------------------------------------------

export async function fetchPrFiles({ repo, pr }: Target, { env, ghCommand, runChild }: Gh) {
  const payload = await ghJson(
    ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/files?per_page=100`],
    { env, ghCommand, runChild },
  );
  return flattenPaginatedSlurp(payload) as any[];
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

// Build the set of "<path>:<line>" pairs GitHub will accept an inline (side
// RIGHT) review comment on: every context or added line inside a diff hunk. A
// removed-only ('-') line only exists on the old (LEFT) side and never
// advances the new-file line counter.
export function buildCommentableLineSet(files: Array<{ filename?: unknown; patch?: unknown }>) {
  const set = new Set<string>();
  for (const file of files) {
    const filename = typeof file?.filename === "string" ? file.filename : null;
    const patch = typeof file?.patch === "string" ? file.patch : null;
    if (!filename || !patch) continue;
    let newLine: number | null = null;
    for (const rawLine of patch.split("\n")) {
      const hunk = rawLine.match(HUNK_HEADER_RE);
      if (hunk) {
        newLine = Number(hunk[1]);
        continue;
      }
      if (newLine === null) continue;
      if (rawLine.startsWith("+") || rawLine.startsWith(" ")) {
        set.add(`${filename}:${newLine}`);
        newLine += 1;
      }
      // '-' (old-file-only) and '\' (no-newline marker) do not advance the
      // new-file line counter.
    }
  }
  return set;
}

export function isLocatableFinding(finding: any, commentableSet: Set<string>) {
  // hasLocatableShape (@dev-loops/core/loop/gate-fanin) is the shared shape
  // floor every producer/consumer of the locatable/non-locatable distinction
  // uses; this adds the one thing only a caller holding the diff can check —
  // whether that file:line actually falls inside it.
  if (!hasLocatableShape(finding)) return false;
  return commentableSet.has(`${resolveFindingFile(finding)}:${finding.line}`);
}

// ---------------------------------------------------------------------------
// The single visible gate surface: one PR review of type COMMENT
// ---------------------------------------------------------------------------

function parseReviewMutationResponse(payload: any) {
  const id: number | null = Number.isInteger(payload?.id) ? payload.id : null;
  const url: string | null = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (id === null) {
    throw new Error("Gate review mutation did not return a review id");
  }
  return { reviewId: id, reviewUrl: url };
}

/**
 * Create the round's ONE review: the verdict-marker body plus one inline
 * comment per locatable finding. GitHub 422s a COMMENT-event review with an
 * empty body, so the caller must always pass a rendered body.
 *
 * `event` defaults to "COMMENT" (draft_gate/pre_approval_gate's only submit
 * mode — GATE-COMMENT-SINGLE-SURFACE). The standalone `review` gate's
 * `pending` submit mode (GATE-REVIEW-SUBMIT-MODES) passes `event: null` so GitHub leaves the
 * review PENDING (author-only draft): a falsy `event` here — `null`, never
 * the parameter-default-triggering `undefined` — omits the `event` key from
 * the payload entirely, which is what the create-review API reads as "leave
 * pending" rather than submitting it.
 */
export async function createGateReview({ repo, pr, headSha, body, comments, allowedRefs, event = "COMMENT" }: Target & { headSha: string; body: string; comments?: any[]; allowedRefs?: AllowedRefs; event?: string | null }, { env, ghCommand, runChild = defaultRunChild }: Gh) {
  // ISSUE/PR-ID GUARD: refuse a verdict body or inline finding comment
  // that emits a raw issue/PR id (fail-closed) unless explicitly allowlisted.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate verdict comment body", allowedRefs });
  for (const comment of comments ?? []) {
    guardCommentBodyNoIssuePrIds(comment?.body, { ref: "gate review inline finding comment", allowedRefs });
  }
  const payload = { commit_id: headSha, body, comments, ...(event ? { event } : {}) };
  const result = await runChild(
    ghCommand as string,
    ["api", "-X", "POST", `repos/${repo}/pulls/${pr}/reviews`, "--input", "-"],
    env,
    `${JSON.stringify(payload)}\n`,
  );
  try {
    assertGhSuccess(result, `gh api POST repos/${repo}/pulls/${pr}/reviews`);
  } catch (error: any) {
    // gh prints only the top-level message to stderr; the 422 detail is in the stdout body.
    throw Object.assign(error, { stdout: result.stdout ?? "" });
  }
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews (POST)" }));
}

/**
 * Correct an existing same-head gate review in place. Only the BODY is
 * mutable this way — GitHub has no endpoint to add inline comments to an
 * already-submitted review — which is exactly why the caller body-files every
 * still-unposted finding on the update path.
 */
export async function updateGateReview({ repo, pr, reviewId, body, allowedRefs }: ReviewTarget & { body: string; allowedRefs?: AllowedRefs }, { env, ghCommand, runChild = defaultRunChild }: Gh) {
  // ISSUE/PR-ID GUARD — see createGateReview.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate verdict comment body", allowedRefs });
  const result = await runChild(
    ghCommand as string,
    ["api", "-X", "PUT", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`, "--input", "-"],
    env,
    `${JSON.stringify({ body })}\n`,
  );
  assertGhSuccess(result, `gh api PUT repos/${repo}/pulls/${pr}/reviews/${reviewId}`);
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews (PUT)" }));
}

/**
 * Find the authenticated caller's own PENDING (author-only draft) review on
 * this PR. GitHub allows only ONE pending review per user per PR (PR-scoped,
 * not head-scoped), so ANY create 422s while one exists on whatever head
 * (GATE-REVIEW-SUBMIT-MODES): a `--gate review --submit` re-run must resolve it first (submit
 * via `submitPendingReview`, or delete it) rather than POST a second one. A
 * pending review is author-only, so its marker is never `visible` — this
 * reads the raw reviews list instead.
 *
 * No author-identity check is needed (GitHub lists a PENDING review only to
 * its own author), but "the caller's own" is not the same as "this tool's
 * own": the token may have a MANUAL pending draft from the GitHub UI.
 * Submitting or deleting that would be data loss, so this fails closed to a
 * dev-loops draft — only a pending review whose body carries the
 * `### Gate review: \`review\`` header (REVIEW_GATE_PENDING_HEADER_RE) is
 * treated as resolvable; a foreign/manual draft is left untouched and makes
 * this throw `own_pending_review_blocks_post` with the review id and a
 * `recovery`. The returned `sameHead` flag reports whether the pending
 * review's `commit_id` matches this round's head, so the caller can submit a
 * same-head pending as-is but clear a stale one before creating fresh (a
 * stale pending left in place would 422 the create). Returns
 * `{ id, commitId, body, commentUrl, sameHead }`, or `null` when no pending
 * review with an integer id exists.
 */
// Anchored to the START of the body (no `m` flag): a foreign draft that
// merely quotes the header line lower down must never match (GATE-REVIEW-SUBMIT-MODES).
// GATE_REVIEW_COMMENT_HEADER_RE (core) is scoped to draft_gate/
// pre_approval_gate only, so `review`'s own header is matched locally here.
const REVIEW_GATE_PENDING_HEADER_RE = /^###[ \t]+Gate review:[ \t]*`review`[ \t]*(?:\r?\n|$)/;

const GATE_TERMS_RE = /\b(?:judge|act|defer|reject|cluster|round|floor|unjudged|ledger|gate)\b/iu;
const RULE_ID_TOKEN_RE = /[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+/g;
let knownRuleIds: ReturnType<typeof loadKnownRuleIds> | undefined;

/**
 * Fail-closed vocabulary guard of the human-mode review text (inline comment, body, body with opener).
 * It scans the visible part only: the text before the collapsed block, without HTML comments, fenced blocks, code spans and link destinations.
 * It refuses a gate term, a configured angle name in a label form (in parentheses or before a colon) or a registered rule id.
 * `source` picks the recovery: "opener" names the opener file, "draft" discards the kept pending draft first, anything else (finding or judge text) amends the ledger text.
 */
export function assertHumanReviewVocabulary(text: string, { angleNames = [], source = "finding", where = "" }: { angleNames?: string[]; source?: string; where?: string } = {}) {
  // Fenced blocks follow CommonMark: the close is a run of the same character at least as long as the opener, and a backtick opener has no backtick in its info string. An unclosed fence stays visible.
  const lines = String(text).split(REVIEW_DETAILS_OPEN)[0].replace(/<!--[\s\S]*?-->/g, "").split("\n");
  const visible: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const opener = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[i]);
    if (opener && !(opener[1][0] === "`" && opener[2].includes("`"))) {
      const close = new RegExp(`^ {0,3}${opener[1][0]}{${opener[1].length},}[ \\t]*$`);
      const end = lines.findIndex((l, k) => k > i && close.test(l));
      if (end > i) {
        i = end;
        continue;
      }
    }
    visible.push(lines[i]);
  }
  const prose = visible.join("\n")
    .replace(BALANCED_CODE_SPAN_RE, "")
    .replace(/(\[[^\]\n]*\])\([^)\s]*\)/g, "$1");
  const labelRe = (name: string) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\(\\s*${escaped}\\s*\\)|(?<![\\w-])${escaped}:`, "iu");
  };
  const fromMatch = (kind: string, m: RegExpExecArray | null) => m && ([kind, m[0], m.index] as const);
  const ruleToken = (prose.match(RULE_ID_TOKEN_RE) ?? []).find((token) => (knownRuleIds ??= loadKnownRuleIds()).has(token));
  const hit = [
    fromMatch("gate term", GATE_TERMS_RE.exec(prose)),
    ...angleNames.map((name) => fromMatch("angle label", labelRe(name).exec(prose))),
    ruleToken && (["rule id", ruleToken, prose.indexOf(ruleToken)] as const),
  ].find(Boolean);
  if (!hit) return;
  const [kind, found, index] = hit;
  const recovery = source === "opener"
    ? "edit the opener file to reword or remove the term"
    : source === "draft"
      ? "run --submit discard --interactive-confirm to drop the pending draft (then the same call with --confirmed-preview and the returned preview sha256), rerun --submit pending and then rerun the opener"
      : "change the finding text with scripts/github/write-gate-findings-log.mjs --gate review --amend-text <file> (see --help; when no preview exists, a call with an unknown fingerprint lists every finding with its fingerprint and writes nothing) and rerun --submit pending";
  const lineEnd = prose.indexOf("\n", index);
  const line = prose.slice(prose.lastIndexOf("\n", index - 1) + 1, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 100);
  throw Object.assign(new Error(`human review text refused: it holds the ${kind} "${found}" in "${line}"${where ? ` (${where})` : ""}. Recovery: ${recovery}.`), { recovery });
}

export async function findOwnPendingReview({ repo, pr, headSha }: Target & { headSha: string }, { env, ghCommand, runChild = defaultRunChild }: Gh) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), { env, ghCommand, runChild });
  // A draft that carries a pending opener (ADR 3905) starts with the opener, so the header is read inside the wrapper.
  // CRLF becomes LF once, so the wrapper close and the header match and the returned body are LF text.
  const bodyOf = (r: any): string => (typeof r?.body === "string" ? r.body.replace(/\r\n/g, "\n") : "");
  const pending = (flattenPaginatedSlurp(payload) as any[]).filter((r) => r?.state === "PENDING" && Number.isInteger(r?.id));
  const match = pending.find((r) => REVIEW_GATE_PENDING_HEADER_RE.test(unwrapReviewDetails(bodyOf(r))));
  if (!match) {
    if (pending.length === 0) return null;
    // GitHub allows one pending review per user, so a create would 422. The tool never submits, rewrites or deletes a draft it does not recognize (GATE-REVIEW-SUBMIT-MODES).
    const recovery = `operator: submit or delete pending review ${pending[0].id} on the pull request, then rerun --submit pending`;
    throw Object.assign(
      new Error(`Cannot post the review verdict for ${repo}#${pr}: your own pending review ${pending[0].id} blocks it (own_pending_review_blocks_post). Its body does not carry the review gate header. Recovery: ${recovery}.`),
      { reason: "own_pending_review_blocks_post", reviewId: pending[0].id, recovery },
    );
  }
  const commitId: string | null = typeof match.commit_id === "string" ? match.commit_id : null;
  return {
    id: match.id as number,
    commitId,
    body: bodyOf(match),
    commentUrl: typeof match.html_url === "string" && match.html_url.trim().length > 0 ? match.html_url.trim() as string : null,
    sameHead: commitId !== null && commitId === headSha,
  };
}

/**
 * Find the caller's own PENDING review of any body. GitHub lists a PENDING review only to its
 * author, so a PENDING entry in the reviews list is the caller's. `isToolDraft` marks a review
 * that `buildDraftReviewBody` wrote (the UI review's head-pinned draft). Returns `null` when none.
 */
export async function findOwnPendingDraft({ repo, pr }: Target, gh: Gh) {
  const match = (flattenPaginatedSlurp(await ghJson(prReviewsApiArgs(repo, pr), gh)) as any[])
    .find((r) => r?.state === "PENDING" && Number.isInteger(r?.id));
  if (!match) return null;
  return { id: match.id as number, isToolDraft: typeof match.body === "string" && match.body.startsWith(DRAFT_VERDICT_PREFIX) };
}

/**
 * Find the caller's OWN same-head SUBMITTED review-gate review — the round's
 * existing surface for a `--gate review` rerun. Sibling of findOwnPendingReview
 * for the submitted (no longer PENDING) case: once submitted a review is no
 * longer PENDING, so findOwnPendingReview stops seeing it and a naive rerun
 * would POST a duplicate. Matches only a review whose `state` is not PENDING,
 * whose `commit_id` equals this round's head, and whose body opens with the
 * `### Gate review: \`review\`` header (REVIEW_GATE_PENDING_HEADER_RE).
 *
 * Author identity is REQUIRED here (unlike findOwnPendingReview): GitHub lists
 * EVERY submitted review, not only the caller's own, so a foreign author's
 * same-head review-gate review must never be treated as this tool's surface.
 * The `api user` login read is deferred until a header/head candidate exists,
 * so the common create path (no prior review) pays only the reviews list read.
 * Returns `{ id, body, commentUrl }` or `null`.
 */
export async function findOwnSubmittedReview({ repo, pr, headSha }: Target & { headSha: string }, gh: Gh) {
  const payload = await ghJson(prReviewsApiArgs(repo, pr), gh);
  const candidates = (flattenPaginatedSlurp(payload) as any[]).filter((r) =>
    r?.state !== "PENDING"
    && Number.isInteger(r?.id)
    && typeof r?.commit_id === "string"
    && r.commit_id === headSha
    && REVIEW_GATE_PENDING_HEADER_RE.test(typeof r?.body === "string" ? r.body : ""),
  );
  if (candidates.length === 0) return null;
  const login = await resolveAuthenticatedLogin(gh);
  const own = candidates.find((r) =>
    typeof r?.user?.login === "string" && r.user.login.length > 0 && r.user.login === login,
  );
  if (!own) return null;
  return {
    id: own.id as number,
    body: typeof own.body === "string" ? own.body as string : "",
    commentUrl: typeof own.html_url === "string" && own.html_url.trim().length > 0 ? own.html_url.trim() as string : null,
  };
}

/**
 * Submit an existing PENDING review via
 * `POST /repos/<owner>/<repo>/pulls/<pr>/reviews/<id>/events`, mapping the
 * review-gate submit mode's event (`COMMENT` | `REQUEST_CHANGES` | `APPROVE`).
 * This preserves the pending review's already-attached inline comments — the
 * events endpoint submits the draft as-is; only the event (and an optional body
 * override) are sent. Distinct from `createGateReview`, which would 422 when a
 * pending review already exists (GATE-REVIEW-SUBMIT-MODES).
 */
export async function submitPendingReview({ repo, pr, reviewId, event, body }: ReviewTarget & { event: string | null; body?: string },{ env, ghCommand, runChild = defaultRunChild }: Gh) {
  const payload = { event, ...(typeof body === "string" && body.length > 0 ? { body } : {}) };
  const result = await runChild(
    ghCommand as string,
    ["api", "-X", "POST", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`, "--input", "-"],
    env,
    `${JSON.stringify(payload)}\n`,
  );
  assertGhSuccess(result, `gh api POST repos/${repo}/pulls/${pr}/reviews/${reviewId}/events`);
  return parseReviewMutationResponse(parseJsonText(result.stdout, { label: "gh api pulls reviews events (POST)" }));
}

/**
 * Delete an existing PENDING review via
 * `DELETE /repos/<owner>/<repo>/pulls/<pr>/reviews/<id>` — the "Discard" submit
 * choice (GATE-REVIEW-SUBMIT-MODES), distinct from "Leave pending" which leaves the draft in
 * place. Only ever called on the caller's OWN pending review (resolved via
 * `findOwnPendingReview`).
 */
export async function discardPendingReview({ repo, pr, reviewId }: ReviewTarget, { env, ghCommand, runChild = defaultRunChild }: Gh) {
  const result = await runChild(
    ghCommand as string,
    ["api", "-X", "DELETE", `repos/${repo}/pulls/${pr}/reviews/${reviewId}`],
    env,
  );
  assertGhSuccess(result, `gh api DELETE repos/${repo}/pulls/${pr}/reviews/${reviewId}`);
  return { reviewId };
}
