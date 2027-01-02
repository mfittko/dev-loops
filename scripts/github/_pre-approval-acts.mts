// The draft verification of prior pre-approval code acts (`--verify-pre-approval`).
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isSameDefect } from "./_gate-finding-text.mts";
import { shellQuote } from "../_cli-primitives.mts";
import { resolveAuthenticatedLogin } from "./_viewer-login.mts";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import { countUnresolvedGateAuthoredThreads, fetchThreadsWithFullBodies, priorPreApprovalCodeAct, readGateFindingsLedger } from "./_round-ledger.mts";
import { fixedActThreadMembers, parseFindingMarker } from "./_finding-markers.mts";
import { assertReplyTargetFromSnapshot, replyAndMaybeResolve, validateReplyTarget } from "./_review-thread-mutations.mts";
import { resolveThread } from "@dev-loops/core/github/pr-writes";
import { resolveGateArtifactTmpRoot } from "../loop/_repo-root-resolver.mts";
import { resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { provenanceConsistencyError } from "@dev-loops/core/loop/fanout-provenance";
import { prBodySha256 } from "./_gate-context-reader.mts";
import { buildGateEmitPlanPath, buildPreApprovalVerificationPath } from "./_gate-artifact-paths.mts";
import { readSealed, writeSealed } from "./_gate-artifact-seal.mts";
import { findingFingerprintMatches, runActClosePass, unreadableFailure, type CloseTarget, type Failure, type Gh, type Json } from "./_thread-close-pass.mts";

type Member = { fp: string | null; angle: string | null };
type VerifyOptions = { repo: string; pr: number; headSha: string; ledgerPath?: string; tmpRoot?: string };

const VERIFICATION_RECOVERY = {
  prior_act_unverified: "Recover the settled pre-approval code-act ledger for this member and rerun gate coordination.",
  angle_not_reviewed: "Run the scoped review for this angle at the current head and rerun the close.",
  finding_recurred: "Address the recurring finding, obtain clean draft evidence at the updated head and rerun verification.",
  head_changed: "Rerun gate coordination and verification at the new head or PR body.",
  close_failed: "Check the disposition failure and rerun the close with current evidence.",
  thread_changed: "Plan a new verification round for the current review threads.",
};

async function readVerificationEvidence(target: { repo: string; pr: number; headSha: string }, ledger: Json, repoRoot: string) {
  const error = "Run a fresh verification round with write-gate-context --verify-pre-approval and supply its current review ledger.";
  const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(target));
  const dispatchPath = path.resolve(repoRoot, buildGateEmitPlanPath({ ...target, gate: "review" }));
  const [receipt, dispatch] = await Promise.all([readSealed(receiptPath, { requireSeal: true }), readFile(dispatchPath, "utf8")])
    .then((texts) => texts.map((text): Json => JSON.parse(text)))
    .catch((cause) => { throw new Error(error, { cause }); });
  const matches = (artifact: Json) => artifact?.repo === target.repo && artifact.pr === target.pr && artifact.headSha === target.headSha;
  // The dispatch plan's pr may be a non-canonical numeric string, so this check alone compares by numeric value.
  const dispatchMatches = (artifact: Json) => artifact?.repo === target.repo && Number(artifact.pr) === target.pr && artifact.headSha === target.headSha;
  if (!matches(receipt) || !dispatchMatches(dispatch) || dispatch.gate !== "review" || !receipt.id
      || dispatch.preApprovalVerificationId !== receipt.id || dispatch.roundId !== ledger.roundIdentity.roundId
      || receipt.prBodySha256 !== ledger.prBodySha256 || !Array.isArray(receipt.threads) || !Array.isArray(dispatch.units)) {
    throw new Error(error);
  }
  const fresh = new Set();
  for (const unit of dispatch.units) {
    const reads = unit?.workOrder?.requiredReads;
    if (!Array.isArray(unit?.angles) || !Array.isArray(reads) || reads.some((read) => ["known-findings", "prior-dispositions"].includes(read?.kind))
        || !reads.some((read) => read?.kind === "pr-body" && read.sha256 === ledger.prBodySha256)) throw new Error(error);
    for (const angle of unit.angles) {
      if (ledger.provenance.perAngle.some((entry: Json) => entry?.angle === angle && entry.carriedFromHead === undefined
          && entry.dispatchId === unit.executionIdentity && typeof unit.executionIdentity === "string")) fresh.add(angle);
    }
  }
  return { receipt, fresh };
}

function mayRecur(old: Json, finding: Json) {
  if (isSameDefect({ ...old, judgeDisposition: finding.judgeDisposition }, finding)) return true;
  // Edits can shift the line. Only distinct keys rule out recurrence within a file and angle.
  const file = resolveFindingFile(old);
  return Boolean(file) && file === resolveFindingFile(finding) && old.angle === finding.angle
    && (!old.defectKey || !finding.defectKey || old.defectKey === finding.defectKey);
}

export async function verifyPreApprovalActs(options: VerifyOptions, gh: Gh, repoRoot: string, parseError: (message: string) => Error) {
  const { repo, pr, headSha, ledgerPath } = options;
  const ledger = ledgerPath === undefined ? null : await readGateFindingsLedger(ledgerPath, { errorFactory: parseError, requireSeal: true });
  if (ledger && (ledger.repo !== repo || ledger.pr !== pr || ledger.headSha !== headSha || ledger.gate !== "review"
      || ledger.executionMode !== "fanout_fanin" || !["clean", "findings_present"].includes(ledger.verdict)
      || ledger.overallVerdict === "blocked" || ledger.roundIdentity?.completed !== true
      || typeof ledger.roundIdentity.roundId !== "string" || !ledger.roundIdentity.roundId.trim()
      || provenanceConsistencyError(ledger.provenance))) {
    throw new Error("Supply a settled fan-out review ledger for this repo, PR and head. Rerun the scoped review if the head moved.");
  }
  // An amended text can differ from the reviewer's, so it is no evidence that an earlier finding did not recur.
  if (ledger?.amendments !== undefined) {
    const recovery = `rerun \`gate write-findings-log --repo ${repo} --pr ${pr} --gate review --head-sha ${headSha} --findings-file <the round's fan-in ledger.json>\`, then rerun this command with --ledger and the path that write returns`;
    throw Object.assign(new Error(`Amended review ledger refused: its finding text was changed with --amend-text. Recovery: ${recovery}.`), { recovery });
  }
  const target = { repo, pr, headSha };
  const evidence = ledger ? await readVerificationEvidence(target, ledger, repoRoot) : null;
  const assertCurrent = async () => {
    const live = await runGhJson(["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,isDraft,state,body"], gh);
    if (live?.isDraft !== true || live.state !== "OPEN" || normalizeFullHeadSha(live.headRefOid) !== headSha
        || typeof live.body !== "string" || (ledger && prBodySha256(live.body) !== ledger.prBodySha256)) {
      throw Object.assign(new Error(VERIFICATION_RECOVERY.head_changed), { code: "head_changed" });
    }
    return prBodySha256(live.body);
  };
  const prBodyDigest = await assertCurrent();
  const login = await resolveAuthenticatedLogin(gh);
  const { threads: listing, snapshot } = await fetchThreadsWithFullBodies({ repo, pr }, gh);
  const resolved = new Set(snapshot.threads.filter((thread: Json) => thread.isResolved).map((thread: Json) => thread.id));
  const threads = listing.filter((thread) => !resolved.has(thread.threadId));
  const tmpRoot = options.tmpRoot ?? resolveGateArtifactTmpRoot(repoRoot);
  const lookup = { repo, pr, headSha, tmpRoot, repoRoot };
  const angles = new Set<string | null>();
  const plannedThreads: Json[] = [];
  const unverified: { threadId: string; fingerprint: string | null; angle: string | null; reason: string; recovery: string }[] = [];
  const unreadableFailures: Failure[] = [];
  const rerun = `--verify-pre-approval --repo ${repo} --pr ${pr} --head-sha ${headSha}${ledger ? ` --ledger ${shellQuote(ledgerPath)}` : ""}${options.tmpRoot ? ` --tmp-root ${shellQuote(options.tmpRoot)}` : ""}`;
  const selectors = new Map<string, Json[]>();
  const record = (threadId: string, { fp, angle }: Member, reason: keyof typeof VERIFICATION_RECOVERY) => {
    unverified.push({ threadId, fingerprint: fp, angle, reason, recovery: VERIFICATION_RECOVERY[reason] });
  };
  const planned = new Map<string, Json>(evidence?.receipt.threads.map((entry: Json) => [entry.id, entry]));
  for (const thread of threads) {
    if (thread.isResolved) continue;
    const failure = unreadableFailure(thread, login, rerun);
    if (failure) unreadableFailures.push(failure);
    const saved = planned.get(thread.threadId);
    const review = snapshot.rootReviews.get(thread.threadId);
    const marker = parseFindingMarker(thread.body);
    const current = thread.author === login && marker && marker.severity !== "question" && marker.disposition !== "deferred"
      ? fixedActThreadMembers(thread.body, marker) : [];
    if (saved && (saved.reviewId !== review?.id || saved.round !== marker?.round
        || JSON.stringify(saved.members.map(({ priorHead, ...member }: Json) => member)) !== JSON.stringify(current))) {
      for (const member of saved.members) record(thread.threadId, member, "thread_changed");
      continue;
    }
    if (!current.length) continue;
    const members = [];
    const recurring = new Set();
    for (const member of current) {
      // cast: `current` holds members only for a marker, and priorPreApprovalCodeAct refuses a malformed member before it reads `fp`.
      const prior = await priorPreApprovalCodeAct({ ...lookup, ...(member as { fp: string; angle: string }), review, round: marker!.round });
      const plannedMember = { ...member, priorHead: prior?.headSha ?? null };
      members.push(plannedMember);
      // Fresh reviewers have not judged the finding yet.
      if (prior && ledger?.findings.some((finding) => findingFingerprintMatches(finding, member.fp!) // cast (and `findings!`): a prior act names its fingerprint and findings.
          || prior.findings!.some((old) => mayRecur(old, finding)))) {
        recurring.add(plannedMember);
      }
    }
    const plannedThread = { id: thread.threadId, reviewId: review?.id, round: marker!.round, members }; // cast: `current` is not empty, so there is a marker.
    const matchesPlan = JSON.stringify(saved) === JSON.stringify(plannedThread);
    let verified = Boolean(evidence);
    for (const member of members) {
      let reason: keyof typeof VERIFICATION_RECOVERY | undefined;
      if (!member.priorHead) reason = "prior_act_unverified";
      else if (recurring.has(member)) reason = "finding_recurred";
      else if (evidence && !matchesPlan) reason = "thread_changed";
      else if (evidence && !evidence.fresh.has(member.angle)) reason = "angle_not_reviewed";
      if (reason) {
        verified = false;
        record(thread.threadId, member, reason);
      }
    }
    if (members.every(({ priorHead }) => priorHead)) {
      for (const { angle } of members) angles.add(angle);
      plannedThreads.push(plannedThread);
    }
    if (verified) selectors.set(thread.threadId, members);
  }
  if (!evidence) {
    const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(target));
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeSealed(receiptPath, JSON.stringify({
      ...target, id: randomUUID(), prBodySha256: prBodyDigest, angles: [...angles].sort(), threads: plannedThreads,
    }));
  }
  const assertCurrentEvidence = async () => {
    await assertCurrent();
    await readVerificationEvidence(target, ledger, repoRoot);
  };
  const close = async (target: CloseTarget, runtime: Gh) => {
    try {
      await assertCurrentEvidence();
      const { comment: originalRoot } = assertReplyTargetFromSnapshot(snapshot, target);
      const readTarget = async () => {
        const { thread, comment, parsed } = await validateReplyTarget(target, runtime);
        // cast: captureParsedReviewThreads sets `rootReviews` on its parsed JSON.
        const review = (parsed as Json).rootReviews.get(target.threadId);
        const originalReview = snapshot.rootReviews.get(target.threadId);
        if (comment.author.login !== login || comment.body !== originalRoot.body
            || review?.id !== originalReview.id || review.body !== originalReview.body) {
          throw Object.assign(new Error(VERIFICATION_RECOVERY.thread_changed), { code: "thread_changed" });
        }
        return thread.isResolved ? null : parsed;
      };
      const live = await readTarget();
      if (!live) return;
      if (!live.comments.some((comment) => comment.threadId === target.threadId
          && comment.author.login === login && comment.body === target.body)) {
        // cast (both): replyAndMaybeResolve has no types yet and infers `null` and a runtime without `runChild`.
        await replyAndMaybeResolve({ ...target, validatedSnapshot: live as never, resolve: false }, runtime as never);
        await assertCurrentEvidence();
        if (!(await readTarget())) return;
      }
      await resolveThread(target.threadId, runtime);
    } catch (error: any) {
      const reason = ["head_changed", "thread_changed"].includes(error?.code) ? error.code : "close_failed";
      for (const member of selectors.get(target.threadId)!) // cast: only a thread of `selectors` reaches this close.
        record(target.threadId, member, reason);
      throw error;
    }
  };
  const { closed, dispositionFailures } = await runActClosePass(
    { label: "draft pre-approval verification", repo, pr, threads, snapshot, login, close },
    gh,
    (thread) => selectors.get(thread.threadId),
    (marker, summary, members) => {
      summary(); // The reply does not quote it, but a thread with no parseable summary stays open.
      return `<!-- dev-loops:verified-pre-approval ${headSha} ${ledger!.prBodySha256 /* cast: a selector needs evidence, which needs a ledger */} ${marker.fp} -->\n`
        + `Verified at draft head ${headSha}. The scoped review did not raise these findings again:\n`
        + members.map(({ fp, angle, priorHead }) => `- ${fp} (${angle}), judged act in pre-approval at ${priorHead}.`).join("\n");
    },
  );
  for (const { threadId } of dispositionFailures) {
    if (unverified.some((item) => item.threadId === threadId)) continue;
    for (const member of selectors.get(threadId!)!) record(threadId!, member, "close_failed"); // cast (all `!`): the close pass reports only threads of `selectors`.
  }
  const failures = [...unreadableFailures, ...dispositionFailures];
  return {
    ok: true, repo, pr, headSha, angles: [...angles].sort(),
    fixedActClosed: closed, unresolvedGateThreadCount: countUnresolvedGateAuthoredThreads(threads, login) - closed,
    unverified, ...(failures.length > 0 ? { dispositionFailures: failures } : {}),
  };
}
