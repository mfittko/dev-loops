// The loop over the gate-authored threads of one close, and what the close command and the draft verification both read.
import { fingerprintFinding, escapeProse } from "./_gate-finding-text.mts";
import { parseFindingMarker, unreadableFindingMarkers } from "./_finding-markers.mts";
import { extractFindingSummary } from "./_finding-rendering.mts";
import { replyAndMaybeResolve } from "./_review-thread-mutations.mts";
import type { fetchThreadsWithFullBodies } from "./_round-ledger.mts";
import type { ghJson as runGhJson } from "@dev-loops/core/github/gh";

// Ledgers, findings and GitHub answers are parsed JSON; each field is checked where it is read.
export type Json = any;
export type Gh = NonNullable<Parameters<typeof runGhJson>[1]>;
export type ReviewThread = Awaited<ReturnType<typeof fetchThreadsWithFullBodies>>["threads"][number];
export type Marker = NonNullable<ReturnType<typeof parseFindingMarker>>;
export type Failure = { commentId: unknown; threadId?: string; severity: string | null; angle: string | null; error: string };
export type CloseTarget = Parameters<typeof replyAndMaybeResolve>[0] & { threadId: string };

export function findingFingerprintMatches(finding: Json, fp: string) {
  try {
    return fingerprintFinding(finding) === fp;
  } catch {
    return false; // A malformed finding (no usable summary) can never fingerprint-match.
  }
}

// One close loop for the close passes: select(thread, marker) returns the evidence to close with (falsy leaves the thread open),
// message(marker, summary, evidence, thread) builds the reply (null leaves the thread open), and label names the pass in a commentId failure.
// summary() throws on a body with no parseable summary, so a message calls it when its reply quotes it or its close requires one.
export async function runActClosePass<E>(
  { label, repo, pr, threads, snapshot, login, allowedRefs = [], close = replyAndMaybeResolve }: { label: string; repo: string; pr: number; threads: ReviewThread[]; snapshot: Json; login: string; allowedRefs?: string[]; close?: (target: CloseTarget, runtime: Gh) => Promise<unknown> },
  { env, ghCommand, runChild }: Gh,
  select: (thread: ReviewThread, marker: Marker) => E | Promise<E>,
  message: (marker: Marker, summary: () => string, evidence: NonNullable<E>, thread: ReviewThread) => string | null | Promise<string | null>,
) {
  let closed = 0;
  const dispositionFailures: Failure[] = [];
  for (const thread of threads) {
    if (thread.isResolved || thread.author !== login) continue;
    const marker = parseFindingMarker(thread.body);
    if (!marker) continue;
    const failure = (error: unknown) => dispositionFailures.push({ commentId: thread.commentId, threadId: thread.threadId, severity: marker.severity, angle: marker.angle, error: error instanceof Error ? error.message : String(error) });
    try {
      const evidence = await select(thread, marker);
      if (!evidence) continue;
      if (!Number.isInteger(thread.commentId) || thread.commentId! <= 0) { // cast: the integer check comes first.
        failure(`${label} thread ${thread.threadId} has no valid root commentId (${String(thread.commentId)}); left open`);
        continue;
      }
      const summary = () => escapeProse(extractFindingSummary(thread.body)).replace(/"/g, "'");
      const body = await message(marker, summary, evidence, thread);
      if (body === null) continue;
      await close(
        // cast: replyAndMaybeResolve has no types yet and infers `null` and `never[]` from its defaults.
        { repo, pr, commentId: thread.commentId!, threadId: thread.threadId, body, resolve: true, validatedSnapshot: snapshot, allowedRefs: allowedRefs as never[] },
        { env, ghCommand, runChild },
      );
      closed += 1;
    } catch (err) {
      failure(err);
    }
  }
  return { closed, dispositionFailures };
}

// The failure entry of an open gate thread that holds an unreadable finding marker, else null. `rerun` is the command of this pass.
export function unreadableFailure(thread: { isResolved?: boolean; author?: string | null; body?: unknown; commentId?: unknown; threadId?: string }, login: string, rerun: string, beforeRerun = ""): Failure | null {
  const unreadable = thread.isResolved || thread.author !== login ? [] : unreadableFindingMarkers(thread.body);
  if (unreadable.length === 0) return null;
  return {
    commentId: thread.commentId, threadId: thread.threadId, severity: null, angle: unreadable[0].angle,
    error: `review comment ${thread.commentId} holds a finding marker that cannot be read (fingerprint ${unreadable.map((m) => m.fp ?? "unknown").join(", ")}), so its finding does not count as closed. Recovery: correct that marker line in the comment on GitHub, ${beforeRerun}then run \`close-gate-findings.mjs ${rerun}\` again.`,
  };
}
