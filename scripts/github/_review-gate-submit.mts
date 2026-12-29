// The standalone review (--gate review): pending, preview, confirm and submit.
// The poster calls these functions in the order of its refusals and writes.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { parseGateReviewCommentMarkerBody } from "@dev-loops/core/github/copilot-helpers";
import { flattenPaginatedSlurp, ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";
import { buildLogPath } from "./_gate-artifact-paths.mts";
import {
  assertHumanReviewVocabulary,
  discardPendingReview,
  findOwnPendingReview,
  submitPendingReview,
  updateGateReview,
} from "./_gate-finding-surface.mts";
import { DEFAULT_EXECUTION_MODE, REVIEW_LEDGER_VALUE_RE, wrapHumanReviewBody } from "./_verdict-body.mts";
import { readReviewLedgerLine } from "./audit-review-marker-presence.mts";
import { resolveGateArtifactTmpRoot, resolveMainWorktreeRoot } from "../loop/_repo-root-resolver.mts";

/** Parsed options, a result or a ledger item: loose data that each function checks where it reads it. */
type Loose = Record<string, any>;
type Gh = Loose & { env: any; ghCommand: any; runChild: any };
type MakeError = (message: string) => Error;

// The `review` gate's submit-mode vocabulary, scoped to --gate review only.
// Mapped to the GitHub create-review `event` value in
// resolveReviewSubmitEvent below: "pending" maps to a falsy value so
// createGateReview (_gate-finding-surface.mjs) omits `event` from the payload
// entirely, leaving the review PENDING (author-only draft). `discard` deletes
// the caller's own pending review; like approve/request-changes it is a
// deliberate destructive choice, so it stays OUT of HEADLESS_ALLOWED and
// requires --interactive-confirm.
export const REVIEW_SUBMIT_MODES = new Set(["pending", "comment", "request-changes", "approve", "discard"]);
const DEFAULT_REVIEW_SUBMIT_MODE = "comment";
// Only these two modes may ever be reached without a deliberate interactive
// choice (--auto/headless review runs, and the default when --submit is
// omitted). approve/request-changes/discard are reachable only via the review
// skill's interactive multiple-choice, never automatically.
export const HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES = new Set(["pending", "comment"]);
export function resolveReviewSubmitEvent(mode: string): string | null {
  switch (mode) {
    case "pending": return null;
    // discard never submits a review event — it deletes the pending draft — so
    // it maps to a falsy event and is dispatched on its own path.
    case "discard": return null;
    case "comment": return "COMMENT";
    case "approve": return "APPROVE";
    case "request-changes": return "REQUEST_CHANGES";
    default: throw new Error(`Unreachable --submit mode: ${mode}`);
  }
}
// One home for the --human-opener-file flag refusals; the parse path and the post both call it.
export function assertHumanOpenerFlags(options: Loose, submit: string | undefined, makeError: MakeError): void {
  const interactiveRecovery = "run the interactive submit choice (--interactive-confirm with --submit comment or approve, never --auto)";
  const refuse = (reason: string, recovery: string) => Object.assign(makeError(`--human-opener-file refused: ${reason} Recovery: ${recovery}.`), { recovery });
  if (options.gate !== "review") throw refuse("it is scoped to --gate review.", "pass --gate review");
  if (options.auto) throw refuse("it is refused with --auto.", submit === "pending" ? "drop --auto (a pending opener post needs no --interactive-confirm)" : interactiveRecovery);
  // A pending draft is author-only and sends no review event, so the pending opener needs no confirm token (ADR 3905).
  if (submit !== "pending" && options.interactiveConfirm !== true) throw refuse("it requires --interactive-confirm.", interactiveRecovery);
  if (submit == null) throw refuse("it requires --submit pending, comment or approve.", interactiveRecovery);
  if (submit !== "pending" && submit !== "comment" && submit !== "approve") throw refuse(`--submit ${submit} is not supported (only pending, comment or approve).`, interactiveRecovery);
}
// --confirmed-preview carries the hash of a previewed body, so it only means something next to --interactive-confirm.
export function assertConfirmedPreviewFlags(options: Loose, makeError: MakeError): void {
  if (options.confirmedPreview === undefined) return;
  const recovery = "run the interactive submit choice without --confirmed-preview first (--interactive-confirm, never --auto), then rerun with the printed previewSha256";
  const refuse = (reason: string, fix = recovery) => Object.assign(makeError(`--confirmed-preview refused: ${reason} Recovery: ${fix}.`), { recovery: fix });
  if (options.gate !== "review") throw refuse("it is scoped to --gate review.", "drop --confirmed-preview, which only the review gate's --interactive-confirm preview prints");
  if (options.auto) throw refuse("it is refused with --auto.");
  if (options.interactiveConfirm !== true) throw refuse("it requires --interactive-confirm.");
  if (!/^[0-9a-f]{64}$/u.test(options.confirmedPreview)) throw refuse("the value must be the 64-character sha256 that the preview printed.");
}

async function readHumanOpener(options: Loose, angleNames: () => any): Promise<string> {
  const refuse = (reason: string, recovery: string) => Object.assign(new Error(`--human-opener-file refused: ${reason} Recovery: ${recovery}.`), { recovery });
  assertHumanOpenerFlags(options, options.submit, (message) => new Error(message));
  const editRecovery = "edit the opener file";
  let opener: string;
  try {
    opener = await readFile(options.humanOpenerFile, "utf8");
  } catch (error: any) {
    throw refuse(`the opener file cannot be read (${error?.code ?? "unknown error"}).`, editRecovery);
  }
  if (opener.trim() === "") throw refuse("the opener file is empty.", "edit the opener file so it holds the opener text");
  // Leading indentation is kept; only trailing whitespace is dropped.
  opener = opener.trimEnd();
  if (/<!|<\?|<\/?(details|summary|pre|script|style|textarea)\b/i.test(opener)) throw refuse("the opener holds an HTML comment, declaration or block tag that would break the wrapper.", editRecovery);
  // The parser keeps the first column-0 match per field, so an opener gate, head SHA or verdict line would win over the review header and make the review parse as gate evidence.
  // The marker parser needs both a gate and a head SHA, so probe each field with a synthetic partner line.
  if (parseGateReviewCommentMarkerBody(`Head SHA: aaaaaaa\n${opener}`) || parseGateReviewCommentMarkerBody(`${opener}\nGate: draft_gate`)) throw refuse("the opener holds a gate, head SHA or verdict field line that the gate parser would read as evidence.", editRecovery);
  // A fence left open at the end swallows the details wrapper. CommonMark: a close needs the same character, at least the opening length and no info string.
  let openFence: string | null = null;
  for (const line of opener.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const [, run = "", info = ""] = match;
    if (openFence === null) {
      if (run[0] === "`" && info.includes("`")) continue; // inline code span, not a fence
      openFence = run;
    } else if (run[0] === openFence[0] && run.length >= openFence.length && info.trim() === "") openFence = null;
  }
  if (openFence !== null) throw refuse("the opener holds an unclosed code fence that would swallow the wrapper.", editRecovery);
  assertHumanReviewVocabulary(opener, { angleNames: angleNames(), source: "opener" });
  return opener;
}

// The flag refusals and the opener read of a post; they run before every GitHub call. A post of another gate passes only when it carries no review flag.
export async function openReviewSubmit(options: Loose, config: any, gh: Gh) {
  const isReviewGate = options.gate === "review";
  // Resolved submit mode for the review gate only; parseUpsertCheckpointVerdictCliArgs
  // already validated --submit, but the post is also a PUBLIC runtime
  // entry (tests, direct callers) that bypasses the CLI parser, so the same
  // fail-closed guard is re-enforced here structurally — never trust
  // the caller's self-identification.
  const submitMode: string | undefined = isReviewGate ? (options.submit ?? DEFAULT_REVIEW_SUBMIT_MODE) : undefined;
  // The PR author read of a pending review run: made at most once, on first use. The inline layout and the submit command both follow it; a failed read takes the human-style default.
  let humanAuthorRead: Promise<boolean> | undefined;
  const readHumanAuthor = (): Promise<boolean> => humanAuthorRead ??= runGhJson(["pr", "view", String(options.pr), "--repo", options.repo, "--json", "author"], { env: gh.env, ghCommand: gh.ghCommand, runChild: gh.runChild })
    .then(({ author }: Loose) => author?.is_bot !== true, () => true);
  // The angle names of the review operation: the vocabulary guard refuses one that stands as a label in human-mode text.
  const reviewAngleNames = () => resolveOperationAnglePool(config, "review");
  // Human-style review: fail closed before any GitHub call, each refusal naming its recovery.
  assertConfirmedPreviewFlags(options, (message) => new Error(message));
  const humanOpener = options.humanOpenerFile === undefined ? undefined : await readHumanOpener(options, reviewAngleNames);
  if (submitMode !== undefined && !HEADLESS_ALLOWED_REVIEW_SUBMIT_MODES.has(submitMode)) {
    if (options.auto) {
      throw new Error(
        `--submit ${submitMode} is not allowed with --auto (headless review runs may only leave a review pending or submit it as a comment); approve/request-changes/discard are reachable only via the interactive submit choice.`,
      );
    }
    if (options.interactiveConfirm !== true) {
      if (submitMode === "discard") {
        throw new Error(
          `--submit discard requires --interactive-confirm (fail closed, #1912): discarding deletes the caller's own pending review, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
        );
      }
      throw new Error(
        `--submit approve|request-changes requires --interactive-confirm (fail closed unless provably interactive, #1888): these are GitHub-native branch-protection signals, reachable only via the review skill's interactive submit choice. Headless/agent callers may use --submit pending or --submit comment.`,
      );
    }
  }
  return { isReviewGate, submitMode, humanOpener, readHumanAuthor, reviewAngleNames };
}

// ADR 2149: the ledger's earlier items that the round did not confirm as addressed.
export function openEarlierItemsOf(ledger: Loose | null | undefined): Loose[] {
  return ((ledger?.priorItems ?? []) as Loose[]).filter((item) => item.status !== "addressed");
}
// ADR 3905: --interactive-confirm alone previews. The call writes nothing and returns the body it would submit with its sha256.
// The same call plus --confirmed-preview <sha256> submits only when the recomputed submit mode and body still hash to that value,
// so a discard or request-changes preview hash never confirms an approve over the same draft body.
function previewOrConfirm(options: Loose, submitMode: string, body: string | null | undefined, baseResult: Loose): Loose | null {
  const previewSha256 = createHash("sha256").update(`${submitMode}\n${body ?? ""}`).digest("hex");
  if (options.confirmedPreview === undefined) return { ...baseResult, action: "preview", previewBody: body ?? "", previewSha256 };
  if (options.confirmedPreview !== previewSha256) {
    const recovery = "rerun without --confirmed-preview to print the current body and its previewSha256, then confirm that hash";
    throw Object.assign(new Error(`--confirmed-preview refused: the hash does not match the body that would be submitted now. Recovery: ${recovery}.`), { recovery });
  }
  return null;
}
// The inline comments of the caller's pending draft, for a preview that would submit or rewrite it. GitHub can omit `line`.
async function readDraftComments({ repo, pr }: Loose, reviewId: unknown, gh: Gh) {
  const pages = await runGhJson(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/reviews/${reviewId}/comments?per_page=100`], gh);
  if (!Array.isArray(pages)) throw new Error(`Cannot preview: the inline comments of review ${reviewId} came back as ${typeof pages}, not a list of pages.`);
  return (flattenPaginatedSlurp(pages) as Loose[]).map(({ path, line, body }) => ({ path, ...(Number.isInteger(line) ? { line } : {}), body }));
}

// Results that leave a pending draft in place, mapped to whether the PR author is human. An already-submitted review has no draft for the submit command to act on.
const PENDING_DRAFT_RESULTS = new WeakMap<object, boolean>();
export function markPendingDraftResult<T extends object>(result: T, human: boolean): T {
  PENDING_DRAFT_RESULTS.set(result, human);
  return result;
}

// PENDING-REVIEW RESOLUTION: GitHub allows only ONE pending review
// per user per PR (PR-scoped, NOT head-scoped), so a --gate review --submit
// re-run must RESOLVE the caller's own pending review rather than POST a
// second one, which 422s regardless of the pending review's head. The
// pending review is author-only so the same-head marker scan
// (summarizeExistingComment, keyed on marker.visible) never sees it; detect
// it directly off the raw reviews list. The poster calls this BEFORE resolveFindingSurface
// so the submit/discard paths skip the round/inline-comment reads a create
// would need.
// The create path previews the final body and only then clears a stale pending draft (ADR 3905), so no GitHub write precedes the confirm.
// Returns `result` when the call ends here; otherwise the poster goes on to the create path.
export async function resolvePendingReview({ options, submitMode, baseResult, ledger, humanOpener, readHumanAuthor, reviewAngleNames }: {
  options: Loose;
  submitMode: string;
  baseResult: Loose;
  ledger: Loose | null | undefined;
  humanOpener: string | undefined;
  readHumanAuthor: () => Promise<boolean>;
  reviewAngleNames: () => any;
}, gh: Gh): Promise<{ result: Loose } | { result?: undefined; stalePending: Loose | null }> {
  const ownPending: Loose | null = await findOwnPendingReview({ repo: options.repo, pr: options.pr, headSha: baseResult.headSha }, gh);
  if ((humanOpener !== undefined || options.requirePending) && !ownPending?.sameHead) {
    throw Object.assign(
      new Error(`${humanOpener !== undefined ? "--human-opener-file" : "--require-pending"} refused: no own same-head pending review draft exists. Recovery: post --submit pending first, then run the interactive submit choice.`),
      { recovery: "post --submit pending first, then run the interactive submit choice" },
    );
  }
  // The confirm token previews first (ADR 3905): every review call that carries it writes only after the previewed mode-bound hash comes back.
  const needsPreview = options.interactiveConfirm === true;
  if (submitMode === "discard") {
    // Discard deletes the caller's own pending review (any head); with none
    // present it is a no-op (nothing to delete) and must NOT fall through to
    // create one.
    if (ownPending) {
      const preview = needsPreview ? previewOrConfirm(options, submitMode, ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
      if (preview) return { result: preview };
      await discardPendingReview({ repo: options.repo, pr: options.pr, reviewId: ownPending.id }, gh);
    }
    return { result: { ...baseResult, action: ownPending ? "discarded" : "noop", commentId: ownPending ? ownPending.id : null } };
  }
  // A draft of an older round at this head hides this round's findings, so a plain pending submit replaces it through the stale path below.
  const roundLoggedAt = ledger?.loggedAt;
  const replacesOlderRound = submitMode === "pending" && humanOpener === undefined && REVIEW_LEDGER_VALUE_RE.test(roundLoggedAt ?? "")
    && readReviewLedgerLine(ownPending?.body ?? "").ledger !== roundLoggedAt;
  if (ownPending && ownPending.sameHead && !replacesOlderRound) {
    // comment | request-changes | approve (and the pending opener) act on the existing same-head pending review.
    let wrappedBody: string | undefined;
    if (humanOpener !== undefined) {
      wrappedBody = wrapHumanReviewBody(humanOpener, ownPending.body, { approve: submitMode === "approve" });
      try {
        guardCommentBodyNoIssuePrIds(wrappedBody as string, { ref: "human-style review body", allowedRefs: options.allowedRefs });
      } catch (error: any) {
        const recovery = /OPERATOR-OWNED-LINE/.test(error.message)
          ? "edit the opener file to remove the operator-owned line"
          : "edit the opener file to remove the issue or PR reference, or repeat the original --allowed-refs";
        throw Object.assign(new Error(`--human-opener-file refused: ${error.message} Recovery: ${recovery}.`), { recovery });
      }
      // The opener is clean, so a hit here sits in the kept human part of the draft.
      assertHumanReviewVocabulary(wrappedBody, { angleNames: reviewAngleNames(), source: "draft" });
    }
    if (submitMode === "pending") {
      // Pending with an opener rewrites the author-only draft body in place; without one the draft stays as it is (noop).
      const pendingPreview = needsPreview ? previewOrConfirm(options, submitMode, wrappedBody ?? ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
      if (pendingPreview) return { result: { ...pendingPreview, previewComments: await readDraftComments(options, ownPending.id, gh) } };
      if (wrappedBody === undefined) {
        return { result: markPendingDraftResult({ ...baseResult, action: "noop", commentId: ownPending.id, ...(ownPending.commentUrl ? { commentUrl: ownPending.commentUrl } : {}) }, await readHumanAuthor()) };
      }
      const updated = await updateGateReview({ repo: options.repo, pr: options.pr, reviewId: ownPending.id, body: wrappedBody, allowedRefs: options.allowedRefs }, gh);
      return { result: markPendingDraftResult({ ...baseResult, action: "updated", commentId: updated.reviewId ?? ownPending.id, ...((updated.reviewUrl ?? ownPending.commentUrl) ? { commentUrl: updated.reviewUrl ?? ownPending.commentUrl } : {}) }, await readHumanAuthor()) };
    }
    const preview = needsPreview ? previewOrConfirm(options, submitMode, wrappedBody ?? ownPending.body, { ...baseResult, commentId: ownPending.id }) : null;
    if (preview) return { result: { ...preview, previewComments: await readDraftComments(options, ownPending.id, gh) } };
    const submitted = await submitPendingReview(
      { repo: options.repo, pr: options.pr, reviewId: ownPending.id, event: resolveReviewSubmitEvent(submitMode), body: wrappedBody },
      gh,
    );
    return { result: { ...baseResult, action: "submitted", commentId: submitted.reviewId, commentUrl: submitted.reviewUrl } };
  }
  // STALE pending on a DIFFERENT head (or a commit_id-less draft), or an older
  // round's draft at this head: it is not this round's surface, and GitHub's one-pending-per-PR-per-user limit
  // means it would 422 the create. The poster deletes it just before that
  // create, after the preview check, so a preview writes nothing.
  // With no own pending review a fresh review is posted for the round.
  return { stalePending: ownPending };
}

// ADR 3905: a --interactive-confirm call previews the final body before every write of the create path: the submitted-review update, the ticks and the stale-pending delete.
export function previewFinalReviewBody({ options, submitMode, body, baseResult, ownSubmitted, comments }: {
  options: Loose;
  submitMode: string;
  body: string;
  baseResult: Loose;
  ownSubmitted: Loose | null;
  comments: Loose[];
}): Loose | null {
  if (options.interactiveConfirm !== true) return null;
  const preview = previewOrConfirm(options, submitMode, body, baseResult);
  // A call over an own submitted review creates none, so it lists no comments.
  if (!preview || ownSubmitted) return preview;
  return { ...preview, previewComments: comments.map(({ side, ...comment }) => comment) };
}

function postedSurfaceRoute({ repo, pr, surface, commentId }: Loose): string {
  return surface === "review"
    ? `repos/${repo}/pulls/${pr}/reviews/${commentId}`
    : `repos/${repo}/issues/comments/${commentId}`;
}
export async function readPostedBody(target: Loose, gh: Gh): Promise<string> {
  const payload = await runGhJson(["api", postedSurfaceRoute(target)], { env: gh.env, ghCommand: gh.ghCommand, runChild: gh.runChild });
  if (typeof payload?.body !== "string") throw new Error(`Cannot read the posted gate verdict body at ${postedSurfaceRoute(target)}; rerun the post.`);
  return payload.body;
}
// Read-back confirmation that the just-created/updated surface is retrievable.
// A PR review and an issue comment live on different endpoints, so the check
// follows the surface it wrote. GitHub can lag behind a write, so one retry
// follows a brief wait.
export async function isPostedSurfaceRetrievable(target: Loose, gh: Gh): Promise<boolean> {
  const read = async () => {
    try {
      const payload = await runGhJson(["api", postedSurfaceRoute(target)], { env: gh.env, ghCommand: gh.ghCommand, runChild: gh.runChild });
      return payload?.id != null;
    } catch {
      return false;
    }
  };
  if (await read()) return true;
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return read();
}

// A still-unposted locatable finding would need an inline comment, and
// GitHub exposes no endpoint to add one to an already-submitted review.
// Fail closed rather than silently drop it to body text; --new-round
// posts a fresh review that CAN carry the inline comment.
export function refuseInlineOnSubmittedReview(options: Loose, ownSubmitted: Loose | null, findingSurface: Loose | null | undefined): void {
  if (ownSubmitted && findingSurface && findingSurface.locatable.length > 0) {
    throw new Error(
      `Cannot correct the already-submitted review ${ownSubmitted.id} on ${options.repo}#${options.pr}: `
      + `this round adds ${findingSurface.locatable.length} inline finding(s), and GitHub has no endpoint to add inline `
      + `comments to a submitted review. Re-run with --new-round to post a fresh review round that carries the new inline comment(s).`,
    );
  }
}

// The same-head own submitted review is this round's surface: an equal body is a noop, another body updates it in place.
// `verify` is set in a run context, where the update is read back.
export async function correctSubmittedReview({ options, ownSubmitted, body, baseResult, verify }: {
  options: Loose;
  ownSubmitted: Loose;
  body: string;
  baseResult: Loose;
  verify: boolean;
}, gh: Gh): Promise<Loose> {
  // Byte-identical body: nothing to correct, suppress the duplicate repost.
  if (body === ownSubmitted.body) {
    return {
      ...baseResult,
      action: "noop",
      commentId: ownSubmitted.id,
      ...(ownSubmitted.commentUrl ? { commentUrl: ownSubmitted.commentUrl } : {}),
    };
  }
  // Body-only correction (no new inline comment): update the submitted
  // review body in place instead of creating a duplicate.
  const updated = await updateGateReview(
    { repo: options.repo, pr: options.pr, reviewId: ownSubmitted.id, body, allowedRefs: options.allowedRefs },
    gh,
  );
  const verificationWarning = verify && !await isPostedSurfaceRetrievable({ repo: options.repo, pr: options.pr, surface: "review", commentId: updated.reviewId }, gh)
    ? `Post-update verification failed: review ${updated.reviewId} not retrievable after retry.`
    : null;
  return {
    ...baseResult,
    action: "updated",
    commentId: updated.reviewId,
    ...((updated.reviewUrl ?? ownSubmitted.commentUrl) ? { commentUrl: updated.reviewUrl ?? ownSubmitted.commentUrl } : {}),
    ...(verificationWarning ? { verificationWarning } : {}),
  };
}

const SUBMIT_COMMAND_DROPPED_FLAGS = new Set(["--auto", "--silent", "-s"]);
const SUBMIT_COMMAND_DROPPED_VALUE_FLAGS = new Set(["--submit", "--jq", "--fields", "--human-opener-file", "--confirmed-preview"]);
const SUBMIT_COMMAND_PATH_FLAGS = new Set(["--findings-file", "--findings-json", "--findings-ledger", "--operator-focus-file", "--converged-json", "--spec-authority", "--context-tmp-root"]);

// The other string options. Their separate value token is kept verbatim, even when it looks like a flag.
const SUBMIT_COMMAND_KEPT_VALUE_FLAGS = new Set(["--repo", "--pr", "--gate", "--head-sha", "--verdict", "--findings-summary", "--next-action", "--findings-severity-counts", "--execution-mode", "--inline-reason", "--allowed-refs", "--judge-spec-source", "--judge-unavailable-reason"]);

// The Phase 4 re-run of a pending review: the poster's own argv without the output and mode flags, path values made absolute, and the human-style or plain comment submit as the tail. A relative --spec-authority resolves against specRoot, as the poster resolves it.
export function buildReviewSubmitCommand(argv: string[], { cwd, specRoot = cwd, mainRoot, openerPath }: { cwd: string; specRoot?: string; mainRoot: string; openerPath: string | undefined }): string {
  const kept: string[] = [];
  // What the next token is when the previous flag took a separate value.
  let pending: "drop" | "keep" | { root: string } | null = null;
  for (const token of argv) {
    if (pending === "drop") { pending = null; continue; }
    if (pending === "keep") { kept.push(token); pending = null; continue; }
    if (pending !== null) { kept.push(path.resolve(pending.root, token.trim())); pending = null; continue; }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = eq > 0 ? token.slice(0, eq) : token;
    const inlineValue = eq > 0 ? token.slice(eq + 1) : undefined;
    if (SUBMIT_COMMAND_DROPPED_FLAGS.has(flag)) continue;
    if (SUBMIT_COMMAND_DROPPED_VALUE_FLAGS.has(flag)) {
      if (inlineValue === undefined) pending = "drop";
    } else if (SUBMIT_COMMAND_PATH_FLAGS.has(flag)) {
      kept.push(flag);
      const root = flag === "--spec-authority" ? specRoot : cwd;
      if (inlineValue === undefined) pending = { root };
      else kept.push(path.resolve(root, inlineValue.trim()));
    } else {
      kept.push(token);
      if (eq < 0 && SUBMIT_COMMAND_KEPT_VALUE_FLAGS.has(flag)) pending = "keep";
    }
  }
  const tail = openerPath === undefined ? ["--submit", "comment"] : ["--submit", "comment", "--human-opener-file", openerPath, "--interactive-confirm"];
  return ["dev-loops-run", "--repo-root", mainRoot, "scripts/github/upsert-checkpoint-verdict.mjs", ...kept, "--require-pending", ...tail].map((arg) => shellQuote(arg)).join(" ");
}

// A pending draft result owes Phase 4: add the ready-to-run submit command, and for a human author the path of the opener the coordinator drafts.
export async function withReviewSubmitCommand(result: Loose, argv: string[], options: Loose, { repoRoot = process.cwd() }: { repoRoot?: string } = {}): Promise<Loose> {
  const human = PENDING_DRAFT_RESULTS.get(result);
  if (human === undefined) return result;
  // A supplied --human-opener-file path is the one the submit command reuses.
  const openerPath = human && options.humanOpenerFile
    ? path.resolve(options.humanOpenerFile)
    : human
    ? buildLogPath({ repo: options.repo, pr: options.pr, gate: "review", headSha: result.headSha, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) }).replace(/\.json$/u, ".opener.md")
    : undefined;
  const submitCommand = buildReviewSubmitCommand(argv, { cwd: process.cwd(), specRoot: repoRoot, mainRoot: resolveMainWorktreeRoot(repoRoot), openerPath });
  return { ...result, submitCommand, ...(human ? { openerPath } : {}) };
}
