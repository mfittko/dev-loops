// Durable, auditable record of an EXPLICIT operator decision:
// `withdraw-copilot-review-request.mjs` writes this marker only before it
// removes a stranded Copilot review request on a head that has ADVANCED past
// Copilot's last submitted review, because the delta since that review is
// provably a pure doc/prose bump (the review's own thread resolutions, not new
// reviewable content). The command deletes the marker again when the removal
// fails or the request is still there; it keeps it when the request is gone or
// cannot be read back. Nothing else creates this file — request-copilot-review.mjs and
// detect-pr-gate-coordination-state.mjs only ever READ it, so the suppression it
// grants is never automatic: it exists only because a human ran the withdrawal.
//
// The marker is scoped to the EXACT head SHA recorded at withdrawal time. Any
// further push changes the current head, the marker no longer matches, and
// every reader falls back to the normal (unsuppressed) round-reopening behavior
// — the marker cannot silently outlive the head it was proven for.
//
// Readers additionally re-run the SAME fail-closed classification
// (resolveConvergenceCarryForward over the delta from `lastReviewedHeadSha` to
// the current head) before trusting the marker, rather than trusting its stored
// `reason` blindly — defense in depth against a stale or hand-edited file.
//
// Reuses the existing tmp/copilot-loop/<owner>/<repo>/pr-<n>/ checkpoint
// directory convention (buildDefaultCheckpointDir) rather than inventing a new
// on-disk location.
//
// Fail-closed default anchoring: the writer (a human-run operator tool) and
// the readers (the loop, running in a PR worktree) routinely execute from
// DIFFERENT checkouts of this repo. A plain cwd-relative default would
// silently land the marker where no reader looks — the same cross-process
// evidence-location failure class this repo already solved elsewhere. The
// default DIRECTORY is anchored accordingly:
//   - writer: resolveRepoRoot(process.cwd()) — the writer's own checkout root,
//     not whatever subdirectory the operator happened to be in.
//   - reader: every checkout resolveLedgerCheckouts(process.cwd()) enumerates
//     (this checkout's root + every git worktree, main included), so a marker
//     written in one checkout is still found when read from another — mirrors
//     ledgerExistsInAny in scripts/github/detect-checkpoint-evidence.mjs.
// An explicit checkpointDir (tests; a future --checkpoint-dir override) always
// wins and skips this anchoring/search entirely.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseJsonText } from "../_core-helpers.mts";
import { buildDefaultCheckpointDir } from "./_checkpoint-paths.mts";
import { resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";

const MARKER_FILENAME = "post-convergence-review-suppression.json";

type Json = any; // parsed JSON: a marker file
type Identity = { repo: string; pr: number | string };

export function buildSuppressionMarkerPath(repo: string, pr: number | string, { checkpointDir, repoRoot }: { checkpointDir?: string; repoRoot?: string } = {}) {
  const dir = checkpointDir ?? path.join(repoRoot ?? resolveRepoRoot(process.cwd()), buildDefaultCheckpointDir(repo, pr));
  return path.join(dir, MARKER_FILENAME);
}

function isValidMarker(parsed: Json, { repo, pr }: Identity) {
  if (!parsed || typeof parsed !== "object") return false;
  if (typeof parsed.headSha !== "string" || typeof parsed.lastReviewedHeadSha !== "string") return false;
  // Identity check: reject a marker whose own recorded repo/pr doesn't match
  // the request, so a hand-edited or misplaced file (e.g. found via the
  // multi-checkout search below) cannot be mistaken for this PR's marker.
  if (typeof parsed.repo !== "string" || parsed.repo.trim().toLowerCase() !== String(repo).trim().toLowerCase()) return false;
  if (Number(parsed.pr) !== Number(pr)) return false;
  return true;
}

/**
 * Persist the operator-authorized suppression record. Called only from the
 * head-advanced branch of withdraw-copilot-review-request.mjs, before it
 * removes the stranded review request, so the marker alone does not prove a
 * removal. The caller deletes it when the request is still there, and keeps
 * it when the request is gone or not readable.
 *
 * `headSha` is the exact current head the withdrawal was proven for, `lastReviewedHeadSha` the head of
 * Copilot's last submitted review, `reason` the carry-forward classifier's own reason string and
 * `operatorReason` the operator's --reason, if given.
 */
export async function writeSuppressionMarker(
  { repo, pr, headSha, lastReviewedHeadSha, reason, operatorReason = null }: Identity & { headSha: string | null; lastReviewedHeadSha: string | null; reason: string; operatorReason?: string | null },
  { checkpointDir }: { checkpointDir?: string } = {},
) {
  const filePath = buildSuppressionMarkerPath(repo, pr, { checkpointDir });
  await mkdir(path.dirname(filePath), { recursive: true });
  const record = {
    repo,
    pr,
    headSha,
    lastReviewedHeadSha,
    reason,
    operatorReason,
    withdrawnAt: new Date().toISOString(),
  };
  await writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return { filePath, record };
}

async function readMarkerAt(filePath: string, identity: Identity, onUnread?: () => void) {
  try {
    const text = await readFile(filePath, "utf8");
    const parsed = parseJsonText(text);
    if (!isValidMarker(parsed, identity)) return null;
    return parsed;
  } catch (error) {
    // cast: fs and parse errors are Error objects; only a missing file carries ENOENT.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onUnread?.();
    return null;
  }
}

/**
 * Read the suppression marker, if any. Fails closed to `null` (no suppression)
 * on any read/parse error, including a missing file, malformed content, or a
 * recorded repo/pr identity that doesn't match the request — a corrupt,
 * foreign, or absent marker must never be mistaken for an authorized one.
 *
 * With an explicit `checkpointDir` (tests; a future CLI override), reads
 * exactly that path. Otherwise searches every checkout `resolveLedgerCheckouts`
 * enumerates (this checkout + every git worktree, main included), so a marker
 * written from a different checkout than the one this reader runs in is still
 * found. When the caller passes the current `headSha`, a marker recorded for
 * that exact head wins over any other valid marker — a stale marker in the
 * first-enumerated checkout must not shadow a fresh head-matching one written
 * elsewhere. Without `headSha`, the first valid marker is returned as before.
 */
export async function readSuppressionMarker({ repo, pr, headSha }: Identity & { headSha?: string | null }, { checkpointDir, onUnread }: { checkpointDir?: string; onUnread?: () => void } = {}) {
  if (checkpointDir) {
    return readMarkerAt(buildSuppressionMarkerPath(repo, pr, { checkpointDir }), { repo, pr }, onUnread);
  }
  let fallback = null;
  for (const repoRoot of resolveLedgerCheckouts(process.cwd())) {
    const marker = await readMarkerAt(buildSuppressionMarkerPath(repo, pr, { repoRoot }), { repo, pr }, onUnread);
    if (!marker) continue;
    if (typeof headSha !== "string" || marker.headSha === headSha) return marker;
    fallback ??= marker;
  }
  return fallback;
}
