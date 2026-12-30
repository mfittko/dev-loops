/**
 * The text of the findings comment of post-gate-findings.mjs, and the find, create and update of a marked issue comment.
 */
import "@dev-loops/core/config/gh-settings"; // gh throttle pacing for these writes
import { sanitizeCopilotSummonTokens } from "@dev-loops/core/github/copilot-helpers";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
// Severity vocabulary and its most-urgent-first ordering are owned by finding.mts (re-exported by gate-fanin).
import { SEVERITY_ORDER, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { escapeProse, renderEvidenceOnlyLabel, sanitizeCodeSpan, sanitizeInline } from "./_gate-finding-text.mts";
import { GATE_NAMES } from "./_gate-names.mts";

type Severity = (typeof SEVERITY_ORDER)[number];
export type OmittedCount = { severity: Severity; count: number };
type GhRuntime = { env?: NodeJS.ProcessEnv; ghCommand?: string };

// Derived from SEVERITY_ORDER (never hand-copied) so a severity added there
// is automatically labeled — a hand-copied map would silently render
// "#### undefined (N)" for any severity it forgot.
const SEVERITY_LABELS: Record<string, string> = Object.fromEntries(SEVERITY_ORDER.map((s: string) => [s, s.charAt(0).toUpperCase() + s.slice(1)]));

// The one gate vocabulary of the findings comment, checked by validateAndSanitizeRenderInputs.
const KNOWN_GATES = new Set<string>(GATE_NAMES);

// Hidden marker keyed by GATE ONLY, not head SHA: --head-sha accepts any 7-64
// hex prefix, so keying on its literal value would let a different prefix
// length for the same head miss the marker and post a duplicate. There is
// exactly one findings comment per gate, updated in place each run; the
// reviewed head is still shown in the body for context. The HTML comment is
// not rendered by GitHub but is matched on the raw comment body.
export function buildFindingsMarker({ gate }: { gate: string | null }) {
  return `<!-- dev-loops:gate-findings gate=${gate} -->`;
}

// GitHub rejects an issue comment body over this many characters. Exported so
// the bounding resolver below (and its tests) share the one authoritative
// number rather than a second hand-copied literal.
export const GITHUB_COMMENT_MAX_CHARS = 65536;

type RenderInput = { gate?: any; headSha?: any; findings?: any; omittedCounts?: any; maxChars?: any };

// This module's ONLY render entry point; renderBoundedFindingsCommentBody
// composes it rather than duplicating a render path. Both run the same
// validateAndSanitizeRenderInputs seam, so a new renderable value can never
// bypass validation via either entry point.
export function renderFindingsCommentBody({ gate, headSha, findings, omittedCounts = [], maxChars = GITHUB_COMMENT_MAX_CHARS }: RenderInput) {
  ({ gate, headSha } = validateAndSanitizeRenderInputs({
    gate, headSha, findings, omittedCounts, maxChars, entryPoint: "renderFindingsCommentBody",
  }));
  const marker = buildFindingsMarker({ gate });
  const lines = [
    marker,
    `### Gate fan-out findings: ${gate}`,
    "",
    // Plain text head SHA (no backticks) so GitHub autolinks the commit.
    `Reviewed head: ${headSha}`,
    "",
    "This comment shows only the latest posted round for this gate; earlier rounds' findings are no longer shown here and live on their own per-round gate reviews.",
    "",
  ];
  if (omittedCounts.length > 0) {
    const omittedTotal = (omittedCounts as OmittedCount[]).reduce((sum, { count }) => sum + count, 0);
    const breakdown = (omittedCounts as OmittedCount[]).map(({ severity, count }) => `${count} ${SEVERITY_LABELS[severity]}`).join(", ");
    // Names the bound actually applied (maxChars), never the GitHub default
    // constant, so the posted explanation can never disagree with the limit
    // it was actually rendered against.
    lines.push(
      `**Note:** ${omittedTotal} finding(s) omitted from this comment (${breakdown}) — the full round exceeded this comment's ${maxChars}-character limit. This gate round's disposition ledger (written by write-gate-findings-log.mjs) always carries the complete, unbounded record.`,
      "",
    );
  }
  if (findings.length === 0) {
    lines.push(
      omittedCounts.length > 0
        ? "Every finding for this round is omitted above; none survived the comment length bound."
        : "No findings. All review angles passed for this head.",
    );
    return sanitizeCopilotSummonTokens(lines.join("\n"));
  }
  const grouped = new Map<string, any[]>();
  for (const sev of SEVERITY_ORDER) {
    grouped.set(sev, []);
  }
  for (const finding of findings) {
    // Normalize defensively: a legacy severity spelling reaching this loop
    // unnormalized must still render under its canonical group, not throw.
    grouped.get(normalizeSeverity(finding.severity) as string)!.push(finding);
  }
  for (const sev of SEVERITY_ORDER) {
    const group = grouped.get(sev)!;
    // Skip empty groups: otherwise a zero-finding severity would still
    // render its own "#### <Label> (0)" heading with nothing under it.
    if (group.length === 0) continue;
    lines.push(`#### ${SEVERITY_LABELS[sev]} (${group.length})`);
    for (const finding of group) {
      // Sanitize free-text fields so embedded newlines/whitespace don't break
      // the single-line Markdown list item.
      const summary = escapeProse(finding.summary);
      const dispositionSuffix = finding.disposition ? ` — _${sanitizeInline(finding.disposition)}_` : "";
      // Judge relevance-based disposition, alongside the
      // prior ledger disposition field.
      const judgeSuffix = finding.judgeDisposition
        ? ` — judge: _${sanitizeInline(finding.judgeDisposition)}_${renderEvidenceOnlyLabel(finding)}`
        : "";
      // angle renders inside a code span (backticks); summary is prose. Sanitize
      // angle with sanitizeCodeSpan too: an embedded backtick/newline would
      // otherwise break the span (markdown injection) or split the list item.
      const angle = sanitizeCodeSpan(finding.angle);
      lines.push(`- \`${angle}\`: ${summary}${dispositionSuffix}${judgeSuffix}`);
      if (Array.isArray(finding.files) && finding.files.length > 0) {
        // File refs go inside backticks; sanitize each so whitespace/newlines/
        // backticks can't break the list item, and drop any that sanitize empty.
        const refs = finding.files
          .map((f: unknown) => sanitizeCodeSpan(f))
          .filter((f: string) => f.length > 0)
          .map((f: string) => `\`${f}\``)
          .join(", ");
        if (refs.length > 0) {
          lines.push(`  - files: ${refs}`);
        }
      }
    }
    lines.push("");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  // Neutralize any bare @copilot/`/copilot`* tokens a finding summary quotes
  // (e.g. an excerpt of the anti-summon rule itself) so this comment can never
  // arm request-copilot-review.mjs's anti-summon guard.
  return sanitizeCopilotSummonTokens(lines.join("\n"));
}

// Least-urgent-first drop order when a round's comment exceeds GitHub's
// limit: every less-urgent group drops before any more-urgent one. Reverse
// of SEVERITY_ORDER (most-urgent-first).
const DROP_LEAST_URGENT_FIRST: Severity[] = [...SEVERITY_ORDER].reverse();

// Groups an ordered list of dropped findings into the `omittedCounts` shape
// (`[{ severity, count }]`, least-urgent-first, zero-count severities
// omitted) the comment's omission note renders from.
function summarizeDroppedBySeverity(dropped: any[]) {
  const counts = new Map<string, number>();
  for (const finding of dropped) {
    const severity = normalizeSeverity(finding.severity) as string;
    counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return DROP_LEAST_URGENT_FIRST
    .filter((severity) => counts.has(severity))
    .map((severity) => ({ severity, count: counts.get(severity) }));
}

// Reports an arbitrary invalid value in an error message. Never JSON.stringify:
// it throws on a BigInt and silently renders a Symbol as "undefined", both
// worse than the value the message exists to name. `null` reports as "null"
// rather than the "object" typeof would give.
function describeInvalidValue(value: unknown) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  if (type === "string") return JSON.stringify(value);
  if (type === "bigint") return `${value}n`;
  if (type === "object" || type === "function") return type;
  return String(value); // number, boolean, undefined, symbol
}

// Validates and sanitizes every caller-supplied value renderFindingsCommentBody
// renders, in ONE place called from both renderFindingsCommentBody and
// renderBoundedFindingsCommentBody, so a value newly added to the render can
// never bypass validation by omission on either entry point. `entryPoint`
// names the export that actually ran this call, so a rejection is always
// attributed to the function the caller invoked. Returns the identity-key
// fields ready to render: gate NORMALIZED (trim + lowercase, constrained to
// KNOWN_GATES) and headSha SANITIZED (sanitizeInline); findings' own free-text
// fields are sanitized later, at render time, by renderFindingsCommentBody.
function validateAndSanitizeRenderInputs({ gate, headSha, findings, omittedCounts, maxChars, entryPoint }: RenderInput & { entryPoint: string }) {
  // gate is the comment's IDENTITY key (buildFindingsMarker): an unvalidated
  // blank value would render `gate=undefined` and keep matching that bogus
  // marker on every later run. headSha is SANITIZED, not just non-empty
  // checked: an unsanitized newline-bearing headSha could forge a line-start
  // marker for a DIFFERENT gate. gate is instead normalized (trim + lowercase)
  // and constrained to KNOWN_GATES, a closed vocabulary with no collision
  // surface left to sanitize away.
  if (typeof gate !== "string") {
    throw new Error(`${entryPoint}: gate must be a non-empty string, got ${describeInvalidValue(gate)}`);
  }
  const normalizedGate = gate.trim().toLowerCase();
  if (!KNOWN_GATES.has(normalizedGate)) {
    throw new Error(`${entryPoint}: gate must be one of: ${[...KNOWN_GATES].join(", ")}, got ${describeInvalidValue(gate)}`);
  }
  if (typeof headSha !== "string" || headSha.trim().length === 0) {
    throw new Error(`${entryPoint}: headSha must be a non-empty string, got ${describeInvalidValue(headSha)}`);
  }
  // The render uses the SANITIZED headSha, so a non-blank string that
  // sanitizes to nothing (e.g. a bare "```") must be rejected too, or the
  // identity line renders as the silently-empty "Reviewed head: ".
  if (sanitizeInline(headSha).length === 0) {
    throw new Error(`${entryPoint}: headSha sanitizes to an empty string, got ${describeInvalidValue(headSha)}`);
  }
  if (!Array.isArray(findings)) {
    throw new Error(`${entryPoint}: findings must be an array, got ${describeInvalidValue(findings)}`);
  }
  // for...of, never .forEach (which SKIPS array holes): a sparse findings
  // array must produce the same named, index-bearing error as any other bad
  // element, not reach the render unchecked and crash with an unnamed
  // TypeError.
  let i = 0;
  for (const finding of findings) {
    if (!finding || typeof finding !== "object" || Array.isArray(finding)) {
      throw new Error(`${entryPoint}: findings[${i}] must be an object, got ${describeInvalidValue(finding)}`);
    }
    if (!SEVERITY_ORDER.includes(normalizeSeverity(finding.severity) as string)) {
      throw new Error(`${entryPoint}: findings[${i}].severity must be one of: ${SEVERITY_ORDER.join(", ")}, got ${describeInvalidValue(finding.severity)}`);
    }
    // angle/summary render directly into the comment; unvalidated, they'd post
    // the literal "undefined". The render uses the SANITIZED value, so a raw
    // value that is non-empty but sanitizes to nothing (e.g. a bare "```")
    // must be rejected too, or it renders an empty code span / prose run.
    if (typeof finding.angle !== "string" || finding.angle.trim().length === 0) {
      throw new Error(`${entryPoint}: findings[${i}].angle must be a non-empty string, got ${describeInvalidValue(finding.angle)}`);
    }
    if (sanitizeCodeSpan(finding.angle).length === 0) {
      throw new Error(`${entryPoint}: findings[${i}].angle sanitizes to an empty code span, got ${describeInvalidValue(finding.angle)}`);
    }
    if (typeof finding.summary !== "string" || finding.summary.trim().length === 0) {
      throw new Error(`${entryPoint}: findings[${i}].summary must be a non-empty string, got ${describeInvalidValue(finding.summary)}`);
    }
    if (sanitizeInline(finding.summary).length === 0) {
      throw new Error(`${entryPoint}: findings[${i}].summary sanitizes to an empty string, got ${describeInvalidValue(finding.summary)}`);
    }
    // disposition renders directly into the comment for any truthy value.
    // Only undefined/null/"" are exempted below; every other non-string value
    // (0, false, NaN included) falls through to the typeof-string check and
    // is rejected, or it would post junk ("[object Object]"/"42") instead.
    if (
      finding.disposition !== undefined && finding.disposition !== null && finding.disposition !== ""
      && (typeof finding.disposition !== "string" || finding.disposition.trim().length === 0)
    ) {
      throw new Error(`${entryPoint}: findings[${i}].disposition must be a non-empty string when present, got ${describeInvalidValue(finding.disposition)}`);
    }
    // The render uses the SANITIZED disposition, so a non-blank string that
    // sanitizes to nothing must be rejected too, or it renders the empty
    // italic run " — __".
    if (
      typeof finding.disposition === "string" && finding.disposition.trim().length > 0
      && sanitizeInline(finding.disposition).length === 0
    ) {
      throw new Error(`${entryPoint}: findings[${i}].disposition sanitizes to an empty string, got ${describeInvalidValue(finding.disposition)}`);
    }
    // judgeDisposition has the exact same failure mode as disposition above:
    // an unvalidated truthy non-string is coerced and posted as junk, and a
    // whitespace-only string collapses to an empty italic run.
    if (
      finding.judgeDisposition !== undefined && finding.judgeDisposition !== null && finding.judgeDisposition !== ""
      && (typeof finding.judgeDisposition !== "string" || finding.judgeDisposition.trim().length === 0)
    ) {
      throw new Error(`${entryPoint}: findings[${i}].judgeDisposition must be a non-empty string when present, got ${describeInvalidValue(finding.judgeDisposition)}`);
    }
    if (
      typeof finding.judgeDisposition === "string" && finding.judgeDisposition.trim().length > 0
      && sanitizeInline(finding.judgeDisposition).length === 0
    ) {
      throw new Error(`${entryPoint}: findings[${i}].judgeDisposition sanitizes to an empty string, got ${describeInvalidValue(finding.judgeDisposition)}`);
    }
    // files entries render as code-span file refs; unvalidated, an element
    // would post "undefined"/"null"/"[object Object]" into the comment.
    if (finding.files !== undefined) {
      if (!Array.isArray(finding.files)) {
        throw new Error(`${entryPoint}: findings[${i}].files must be an array, got ${describeInvalidValue(finding.files)}`);
      }
      // for...of (never .forEach, which skips holes) — same rationale as the
      // outer findings loop above.
      let j = 0;
      for (const file of finding.files) {
        if (typeof file !== "string" || file.trim().length === 0) {
          throw new Error(`${entryPoint}: findings[${i}].files[${j}] must be a non-empty string, got ${describeInvalidValue(file)}`);
        }
        // The render silently DROPS a file ref that sanitizes to empty
        // (files.filter), so a raw ref that is non-blank but sanitizes to
        // nothing (e.g. a bare "`") must be rejected here rather than
        // vanish from the rendered comment with no trace.
        if (sanitizeCodeSpan(file).length === 0) {
          throw new Error(`${entryPoint}: findings[${i}].files[${j}] sanitizes to an empty code span, got ${describeInvalidValue(file)}`);
        }
        j += 1;
      }
    }
    i += 1;
  }
  // omittedCounts renders straight into the omission note's breakdown with
  // no SEVERITY_LABELS fallback: an unknown severity would render "undefined",
  // and a non-array value would reach the note's own `.reduce` as an unnamed
  // TypeError. Both are rejected here, by name, before that render is reached.
  if (!Array.isArray(omittedCounts)) {
    throw new Error(`${entryPoint}: omittedCounts must be an array, got ${describeInvalidValue(omittedCounts)}`);
  }
  let m = 0;
  for (const entry of omittedCounts) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${entryPoint}: omittedCounts[${m}] must be an object, got ${describeInvalidValue(entry)}`);
    }
    if (!SEVERITY_ORDER.includes(entry.severity)) {
      throw new Error(`${entryPoint}: omittedCounts[${m}].severity must be one of: ${SEVERITY_ORDER.join(", ")}, got ${describeInvalidValue(entry.severity)}`);
    }
    if (!Number.isInteger(entry.count) || entry.count <= 0) {
      throw new Error(`${entryPoint}: omittedCounts[${m}].count must be a positive integer, got ${describeInvalidValue(entry.count)}`);
    }
    m += 1;
  }
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error(`${entryPoint}: maxChars must be a positive integer, got ${describeInvalidValue(maxChars)}`);
  }
  return { gate: normalizedGate, headSha: sanitizeInline(headSha) };
}

// Renders the findings comment body, degrading ONE FINDING AT A TIME (never a
// whole group, never a silently truncated field) when the full render exceeds
// GitHub's comment length limit — least-urgent finding first, across every
// less-urgent severity group before touching a more-urgent one, so the most
// urgent findings always survive as long as ANY finding would fit. Every
// omission is named in the comment, pointing back at the disposition ledger
// (never length-bounded). Throws (fails closed) when both the emptiest render
// and the render with only its single most-urgent finding kept still cannot
// fit, so a round that cannot be posted is never reported as a success.
export function renderBoundedFindingsCommentBody({ gate, headSha, findings, maxChars = GITHUB_COMMENT_MAX_CHARS }: RenderInput) {
  // This function's OWN gate/headSha bindings must also be normalized/
  // sanitized here, before anything else reads them: the fail-closed throw
  // below interpolates them directly, and dropOrder/renderWithDropped close
  // over them too. Idempotent against renderFindingsCommentBody's own
  // re-validation, since gate/headSha are already normalized by then.
  ({ gate, headSha } = validateAndSanitizeRenderInputs({
    gate, headSha, findings, omittedCounts: [], maxChars, entryPoint: "renderBoundedFindingsCommentBody",
  }));
  const body = renderFindingsCommentBody({ gate, headSha, findings, maxChars });
  if (body.length <= maxChars) {
    return { body, omittedCounts: [] };
  }
  // Least-urgent-first candidate order for individual removal, by INDEX not
  // object identity: an identity-keyed Set would collapse every slot holding
  // the SAME object reference into one drop, under-dropping (and
  // under-counting the omission note) when a findings array repeats a
  // reference.
  const dropOrder: number[] = DROP_LEAST_URGENT_FIRST.flatMap(
    (severity) => (findings as any[])
      .map((_, i) => i)
      .filter((i) => normalizeSeverity(findings[i].severity) === severity),
  );
  // Renders the body with the first `k` (least-urgent-first) findings of
  // dropOrder removed, by index.
  function renderWithDropped(k: number) {
    const droppedIndexes = dropOrder.slice(0, k);
    const dropSet = new Set(droppedIndexes);
    const remaining = (findings as any[]).filter((_, i) => !dropSet.has(i));
    const omittedCounts = summarizeDroppedBySeverity(droppedIndexes.map((i) => findings[i]));
    return { body: renderFindingsCommentBody({ gate, headSha, findings: remaining, omittedCounts, maxChars }), omittedCounts };
  }
  const n = dropOrder.length;
  const fullyDropped = renderWithDropped(n);
  // Dropping the very LAST finding is the one step whose render can grow
  // instead of shrink: the zero-findings branch adds its own "none survived"
  // sentence, which can outweigh that finding's own line. So `fits(n)` alone
  // is not a reliable "nothing fits" probe — `n - 1` can fit even when `n`
  // does not.
  const almostFullyDropped = n > 0 ? renderWithDropped(n - 1) : fullyDropped;
  if (fullyDropped.body.length > maxChars && almostFullyDropped.body.length > maxChars) {
    throw new Error(
      `Gate findings comment for gate "${gate}" at head ${headSha} cannot be rendered within GitHub's ${maxChars}-character comment limit even with every finding dropped, nor with only its single most-urgent finding kept; refusing to post a truncated or partial record.`,
    );
  }
  // Binary-search a drop count that fits: O(n log n) instead of O(n^2) for a
  // large round. The rendered length is NOT strictly non-increasing (dropping
  // a group's first finding also adds that group to the omission note, which
  // can add more characters than the dropped line removed), but the search
  // stays SAFE: `hi` starts at `hiBound`, already confirmed to fit, and is
  // only narrowed to a `mid` whose render was itself just verified to fit — so
  // the returned render is always confirmed, never assumed, to fit `maxChars`.
  // A non-monotonic bump can only cost optimality, never correctness.
  const hiBound = fullyDropped.body.length <= maxChars ? n : n - 1;
  let lo = 1;
  let hi = hiBound;
  let best = hiBound === n ? fullyDropped : almostFullyDropped;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = renderWithDropped(mid);
    if (candidate.body.length <= maxChars) {
      best = candidate;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

// Line-start anchored: every marker this module renders is always the FIRST
// character of its own line. Matching `body.includes(marker)` alone would
// also honor a marker merely QUOTED inside a comment's free text, and this
// result is PATCHed in place by the caller, so a quoted marker must never be
// treated as the genuine, idempotency-keying one.
//
// `author` is the second, orthogonal trust boundary: the caller's own
// authenticated `gh` login. A comment only matches if authored by that login,
// so a foreign comment forging the exact marker shape can never be mistaken
// for this tool's own idempotent comment and PATCHed as if it were. Comments
// here use the raw GitHub REST shape (`user.login`).
//
// `author` is REQUIRED: an omitted author used to fail OPEN (every comment
// matched regardless of author), exactly the forgery this boundary closes.
// Every caller has an authenticated login (resolveAuthenticatedLogin) by the
// time it needs this.
export function findMarkedComment(comments: any[], marker: string, { author }: { author?: string | null } = {}) {
  if (typeof author !== "string" || author.trim().length === 0) {
    throw new Error("findMarkedComment requires a non-empty author (the authenticated gh viewer's own login); omitting it would fail open and let a foreign comment forging the marker be mistaken for this tool's own idempotent comment.");
  }
  for (const comment of comments) {
    if (comment?.user?.login !== author) continue;
    if (comment && typeof comment.body === "string"
      && comment.body.split(/\r?\n/).some((line: string) => line.startsWith(marker))) {
      return comment;
    }
  }
  return null;
}

function parseCommentMutationResponse(payload: any) {
  const commentId: number | null = Number.isInteger(payload?.id) ? payload.id : null;
  const commentUrl: string | null = typeof payload?.html_url === "string" && payload.html_url.trim().length > 0
    ? payload.html_url.trim()
    : null;
  if (commentId === null || commentUrl === null) {
    throw new Error("Gate findings comment mutation did not return a comment id and html_url");
  }
  return { commentId, commentUrl };
}

export async function createComment({ repo, pr, body }: { repo: string; pr: number; body: string }, { env, ghCommand }: GhRuntime) {
  // ISSUE/PR-ID GUARD: refuse a generated comment body that emits a
  // raw issue/PR id (fail-closed) unless explicitly allowlisted.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate findings comment body" });
  const payload = await runGhJson(
    ["api", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`],
    { env, ghCommand },
  );
  return parseCommentMutationResponse(payload);
}

export async function updateComment({ repo, commentId, body }: { repo: string; commentId: number; body: string }, { env, ghCommand }: GhRuntime) {
  // ISSUE/PR-ID GUARD — see createComment.
  guardCommentBodyNoIssuePrIds(body, { ref: "gate findings comment body" });
  const payload = await runGhJson(
    ["api", "-X", "PATCH", `repos/${repo}/issues/comments/${commentId}`, "-f", `body=${body}`],
    { env, ghCommand },
  );
  return parseCommentMutationResponse(payload);
}
