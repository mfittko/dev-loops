/**
 * Carried gate verdicts across a base-only merge (issue 2752 slice 2, ADR 0156,
 * GATE-EXEC-BASE-MERGE-VERDICT-CARRY). A clean verdict marker at an earlier head
 * (the origin head) is presented as current-head only when re-classifying origin..head
 * yields `carry_verdict` AND a GitHub-visible carried-heads record (a hidden-marker PR comment,
 * ADR 0186) holds an entry for the current head whose evidence equals the recomputed evidence.
 * The coordination path records (`record: true`); every other reader only reads, so it never
 * accepts a carry nobody recorded. The record holds heads, decisions and classifier evidence only.
 */
import { createHash } from "node:crypto";

import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { validateBaseMergeCarryEvidence } from "@dev-loops/core/loop/base-merge-verdict-carry";

import { isGhBinaryMissing, restFetchPrView } from "./_gh-rest-fallback.mts";
import { computeBaseMergeCarry } from "./_base-merge-carry.mts";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";

const MAX_ENTRIES = 20;
/** An issue comment as the GitHub API returns it. */
type IssueComment = { id?: number | string; body?: string };
/** One entry of the carried-heads record. */
type CarriedHead = { gate: string; originHead: string; headSha: string; decision: string; evidenceDigest: string };
/** The posted verdict marker that this module reads and copies. */
type GateMarker = { visible?: unknown; verdict?: unknown; contractComplete?: unknown; headSha?: string; converged?: { fixerCommit?: string } | null };
type RunJson = (args: string[]) => any;

// The record stores a digest of the classifier evidence, never the raw blob and path lists.
export const evidenceDigest = (evidence: unknown) => createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
const RECORD_RE = /<!-- dev-loops:carried-heads:v1 (\{.*\}) -->/s;

export function renderCarriedHeadsBody(entries: unknown[]) {
  // `>` is escaped so the JSON can never close the HTML comment early.
  return `<!-- dev-loops:carried-heads:v1 ${JSON.stringify({ entries }).replace(/>/g, "\\u003e")} -->\nAn earlier gate review still applies to the newer commits of this PR, because they only merged the base branch.`;
}

function recordComment(comments: IssueComment[]): { comment: IssueComment | null; entries: any[] } {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const match = RECORD_RE.exec(comments[i]?.body ?? "");
    if (!match) continue;
    try {
      const parsed = JSON.parse(match[1]!); // cast: the group of `RECORD_RE` always matches.
      if (Array.isArray(parsed?.entries)) return { comment: comments[i]!, entries: parsed.entries.filter((e: unknown) => e && typeof e === "object") };
    } catch { /* ponytail: an unparseable record is no record (fail closed) */ }
  }
  return { comment: null, entries: [] };
}

export const parseCarriedHeads = (comments: IssueComment[]) => recordComment(comments).entries;

// Only the known string fields survive: an existing record cannot smuggle arbitrary text into the new body.
const pick = (e: any) => Object.fromEntries(["gate", "originHead", "headSha", "decision", "evidenceDigest"].map((k) => [k, typeof e[k] === "string" ? e[k] : ""]));

// Byte equality with the writer's output, so any visible text added or changed by a person fails it.
export const isCarriedHeadsRecordBody = (body: string) => renderCarriedHeadsBody(parseCarriedHeads([{ body }]).map(pick)) === body;

async function upsertCarriedHead({ repo, pr, comments, entry }: { repo: string; pr: number | string; comments: IssueComment[]; entry: CarriedHead }, runJson: RunJson) {
  const { comment, entries } = recordComment(comments);
  // Bounded record: per gate, only entries for the current origin head survive (another gate's entries are
  // untouched), capped at MAX_ENTRIES, so the comment stays far below the GitHub body limit. A pruned head
  // is simply re-recorded on its next carry.
  const kept = entries.filter((e) => (e.gate !== entry.gate || e.originHead === entry.originHead) && !(e.gate === entry.gate && e.headSha === entry.headSha));
  const body = guardCommentBodyNoIssuePrIds(renderCarriedHeadsBody([...kept, entry].slice(-MAX_ENTRIES).map(pick)), { ref: "carried-heads record comment body" });
  const saved = comment?.id
    ? await runJson(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${comment.id}`, "-f", `body=${body}`])
    : await runJson(["api", "-X", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`]);
  // Later calls in the same run (the second gate) see the entry just written.
  comments.push({ id: saved?.id ?? comment?.id, body });
}

// A converged draft_gate record stands for its fixer commit, so that commit is the origin head; every other marker and gate keeps its own head.
const convergedFixerOf = (marker: GateMarker | null | undefined, gate: string) => (gate === "draft_gate" ? marker?.converged?.fixerCommit : undefined);
const originHeadOf = (marker: GateMarker | null | undefined, gate: string) => convergedFixerOf(marker, gate) || marker?.headSha;

// The candidate shape under which carryGateMarker may carry (baseRef aside).
export function isCarryCandidate(marker: GateMarker | null | undefined, currentHeadSha: string | null | undefined, gate: string) {
  const origin = originHeadOf(marker, gate);
  return Boolean(marker?.visible) && marker!.verdict === "clean" && marker!.contractComplete === true // cast: a visible marker exists.
    && normalizeFullHeadSha(origin ?? "") !== null && normalizeFullHeadSha(currentHeadSha ?? "") !== null && origin !== currentHeadSha;
}

/**
 * @returns {Promise<object>} the marker, rewritten to the current head with `carriedFrom` when
 * the verdict carries, else the marker unchanged.
 */
export async function carryGateMarker(marker: any, { gate, currentHeadSha, baseRef, repoRoot, recorded = [], record = null, onUnread }: { gate: string; currentHeadSha: string; baseRef?: string | null; repoRoot: string; recorded?: any[]; record?: ((entry: CarriedHead) => Promise<void>) | null; onUnread?: () => void }) {
  const origin = originHeadOf(marker, gate)!; // cast: a carry candidate has a full origin head; `isCarryCandidate` below returns first otherwise.
  if (!isCarryCandidate(marker, currentHeadSha, gate) || !baseRef) return marker;
  const evidence = await computeBaseMergeCarry({ prevHead: origin, headSha: currentHeadSha, baseRef, repoRoot, onUnread });
  const valid = evidence.decision === "carry_verdict"
    && validateBaseMergeCarryEvidence(evidence, { expectedSourceHead: origin, expectedNewHead: currentHeadSha }).ok;
  if (!valid) return marker;
  // A converged origin keeps the reviewed head A (where the ledger lives) as convergedFromHeadSha.
  const carried = { ...marker, headSha: currentHeadSha, carriedFrom: origin, ...(convergedFixerOf(marker, gate) ? { convergedFromHeadSha: marker.headSha } : {}) };
  const entry = recorded.find((e) => e.gate === gate && e.originHead === origin && e.headSha === currentHeadSha);
  const digest = evidenceDigest(evidence);
  if (entry) return entry.evidenceDigest === digest ? carried : marker;
  if (!record) return marker;
  try {
    await record({ gate, originHead: origin, headSha: currentHeadSha, decision: evidence.decision, evidenceDigest: digest });
  } catch {
    return marker; // fail closed: an unwritable record costs one gate round, never a crashed detector
  }
  return carried;
}

/**
 * The yes/no carry seam (the fixer emit, GATE-EXEC-POST-BEFORE-FIX, the body-only converged post, the gate
 * coordination detector and the unobservable-review-request record): true only when a verdict posted at
 * `originHead` may stand for `headSha` because every PR blob is identical at both heads (no conflict hunks).
 * It records nothing and returns no verdict marker; `carryGateMarker` is the seam that records an entry.
 * Any failure is false; a failed git read also calls `onUnread`.
 */
export async function fixerEmitCarryAccepts({ originHead, headSha, baseRef, repoRoot }: { originHead?: string | null; headSha?: string | null; baseRef?: string | null; repoRoot: string }, { onUnread }: { onUnread?: () => void } = {}) {
  if (!originHead || !headSha || !baseRef) return false;
  const evidence = await computeBaseMergeCarry({ prevHead: originHead, headSha, baseRef, repoRoot, onUnread });
  return evidence.decision === "carry_verdict"
    && validateBaseMergeCarryEvidence(evidence, { expectedSourceHead: originHead, expectedNewHead: headSha }).ok;
}

/**
 * The single carry seam for every gate-evidence reader: resolves the PR base ref (gh, then the
 * REST fallback when the gh binary is missing) and runs carryGateMarker against the posted
 * carried-heads record. `runJson(args)` runs gh and parses JSON. `comments` is the issue-comment
 * list (pass a copy: a successful record appends to it). A failed base ref or git read calls `onUnread`.
 */
export async function carryFromPostedVerdict(candidate: any, { gate, repo, pr, currentHeadSha, repoRoot, env, runJson, comments, record = false, onUnread }: { gate: string; repo: string; pr: number | string; currentHeadSha: string; repoRoot: string; env?: NodeJS.ProcessEnv; runJson: RunJson; comments: IssueComment[]; record?: boolean; onUnread?: () => void }) {
  if (!isCarryCandidate(candidate, currentHeadSha, gate)) return candidate;
  let view = null;
  try {
    view = await runJson(["pr", "view", String(pr), "--repo", repo, "--json", "baseRefName"]);
  } catch (error) {
    if (isGhBinaryMissing(error)) view = await restFetchPrView(repo, pr, env).catch(() => null);
  }
  const name = typeof view?.baseRefName === "string" ? view.baseRefName.trim() : "";
  if (!name) onUnread?.();
  return carryGateMarker(candidate, {
    gate, currentHeadSha, repoRoot, baseRef: name ? `origin/${name}` : null, onUnread,
    recorded: parseCarriedHeads(comments),
    record: record ? (entry: CarriedHead) => upsertCarriedHead({ repo, pr, comments, entry }, runJson) : null,
  });
}
