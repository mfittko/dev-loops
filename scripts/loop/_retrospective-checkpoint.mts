// The retrospective checkpoint (RETRO-GATE-FAIL-CLOSED): the durable record, its recency against merges on
// the base branch, and the bounded synchronous `gh` read that startup shares with it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveWorkflowConfig } from "@dev-loops/core/config";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import { ghCommandFailed } from "@dev-loops/core/github/gh";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { detectRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { normalizeCheckpointCycleIdentity, resolveCheckpointStateFromArtifact } from "@dev-loops/core/loop/public-dev-loop-routing";
import { gitEnvNoDirOverrides, resolveMainWorktreeRoot } from "./_repo-root-resolver.mts";

export const CHECKPOINT_FILE = ".pi/dev-loop-retrospective-checkpoint.json";

/**
 * Resolve the checkpoint file's REPO ROOT — the main git checkout — from any
 * cwd inside the repo's worktree family (the main checkout, a dev-loop
 * worktree, or a subdirectory of either).
 *
 * `.pi/dev-loop-retrospective-checkpoint.json` is gitignored and lives ONCE
 * per repo, not once per worktree. Resolving it cwd-relative let a worktree's
 * write get silently discarded the moment the worktree is removed (e.g. the
 * post-merge cleanup step) and let the main checkout and a worktree of the
 * same repo disagree about the checkpoint state depending on which one last
 * wrote it. The read path in `scripts/loop/_retrospective-checkpoint.mts` uses this exact same
 * helper so read and write always address one file.
 *
 * This is `resolveMainWorktreeRoot`: the main worktree regardless of which
 * worktree of the same repo `cwd` is inside, ignoring an ambient GIT_DIR, and
 * `cwd` itself when it is not inside a git repo.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function resolveCheckpointRepoRoot(cwd: string) {
  return resolveMainWorktreeRoot(cwd);
}

// Bounds every synchronous `gh` call of startup and of this file (including the
// retrospective-completion query) so a hung/offline `gh` can never block
// startup indefinitely — it fails (and callers treat that as a normal `gh`
// failure) after this timeout instead of hanging forever.
export const GH_CALL_TIMEOUT_MS = 10000;

export function ghJson(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) {
  try {
    const stdout = ghSync(args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GH_CALL_TIMEOUT_MS,
      // Default 1 MiB overflows on 100 long comment bodies (spec-change facts read).
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(String(stdout));
  } catch (err) {
    throw ghCommandFailed(err as Parameters<typeof ghCommandFailed>[0]);
  }
}

// Bounds the best-effort `git fetch` below so a slow/offline remote can never
// delay startup indefinitely.
const RETROSPECTIVE_FETCH_TIMEOUT_MS = 10000;

const COMMIT_ASSOCIATION_MAX_PAGES = 10;
const COMMIT_ASSOCIATION_QUERY = `query($owner:String!,$name:String!,$oid:String!,$after:String) {
  repository(owner:$owner,name:$name) {
    object(expression:$oid) {
      ... on Commit {
        associatedPullRequests(first:100,after:$after) {
          nodes { number state mergedAt baseRefName mergeCommit { oid } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

interface AssociationNode {
  number?: number;
  state?: string;
  mergedAt?: string | null;
  baseRefName?: string;
  mergeCommit?: { oid?: string } | null;
}

interface PendingRetrospective {
  pr: number | null;
  mergeCommit: string | null;
  reason?: string;
}

interface NewerMerge {
  stale: boolean;
  pending: { pr: number; mergeCommit: string } | null;
  reason: string | null;
}

interface AssociationQuery {
  repo: string | null;
  commitSha: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

function resolveCommitPullRequestsFromGitHub({ repo, commitSha, cwd, env }: AssociationQuery) {
  if (typeof repo !== "string" || repo.trim().length === 0) {
    throw new Error("repository identity is required for commit-to-PR association");
  }

  // GraphQL is the sole merge authority: unlike the REST commit-PR endpoint it
  // reports associations against any base branch. Bound pagination and fail
  // closed when the complete connection cannot be verified.
  const [owner, name] = repo.split("/");
  const associations = [];
  let after: string | null = null;
  for (let page = 0; page < COMMIT_ASSOCIATION_MAX_PAGES; page += 1) {
    const args = [
      "api", "graphql",
      "-f", `query=${COMMIT_ASSOCIATION_QUERY}`,
      "-f", `owner=${owner}`,
      "-f", `name=${name}`,
      "-f", `oid=${commitSha}`,
    ];
    if (after !== null) args.push("-f", `after=${after}`);
    const response = ghJson(args, cwd, env);
    if (Array.isArray(response?.errors) && response.errors.length > 0) {
      throw new Error("GraphQL commit-to-PR association response contains errors");
    }

    const connection = response?.data?.repository?.object?.associatedPullRequests;
    if (!connection || !Array.isArray(connection.nodes) || typeof connection.pageInfo?.hasNextPage !== "boolean") {
      throw new Error("GraphQL commit-to-PR association response is malformed");
    }
    associations.push(...connection.nodes.map((node: AssociationNode | null) => ({
      number: node?.number,
      state: node?.state,
      merged_at: node?.mergedAt,
      base: { ref: node?.baseRefName },
      merge_commit_sha: node?.mergeCommit?.oid,
    })));

    if (!connection.pageInfo.hasNextPage) return associations;
    after = connection.pageInfo.endCursor;
    if (typeof after !== "string" || after.length === 0) {
      throw new Error("GraphQL commit-to-PR association pagination cursor is missing");
    }
  }

  throw new Error(`GraphQL commit-to-PR association exceeded ${COMMIT_ASSOCIATION_MAX_PAGES} pages`);
}

function isStrictGitHubRfc3339Timestamp(value: unknown) {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offsetHourText, offsetMinuteText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  return month >= 1 && month <= 12
    && day >= 1 && day <= daysInMonth[month - 1]
    && Number(hourText) <= 23 && Number(minuteText) <= 59 && Number(secondText) <= 59
    && Number(offsetHourText ?? 0) <= 23 && Number(offsetMinuteText ?? 0) <= 59
    && Number.isFinite(Date.parse(value));
}

const UNVERIFIABLE_NEWER_MERGE: Readonly<NewerMerge> = Object.freeze({ stale: true, pending: null, reason: "ancestry_or_association_unverifiable" });

/**
 * Reports whether a commit after `mergeCommit` on `origin/<baseBranch>` is
 * authoritatively associated with a PR merged into that configured base.
 * Local ancestry bounds the candidate commits; GitHub association facts
 * distinguish squash-merged PR commits from direct/release commits.
 *
 * A best-effort `git fetch origin <baseBranch>` runs first so the ordinary
 * case (a commit merged after this checkout last fetched) resolves correctly;
 * the fetch failing is not fatal on its own — an already-current local
 * `origin/<baseBranch>` still answers correctly without it.
 *
 * Returns `stale: true` (fail closed) when `mergeCommit` cannot be resolved against
 * `origin/<baseBranch>` at all — unfetched, a shallow clone missing the
 * history, or a garbage value. An unverifiable discharge claim must not be
 * trusted, so "cannot tell" collapses to the same outcome as "yes, something
 * newer exists" rather than a separate "unknown" state.
 *
 * This repo squash-merges, so filtering local history with `--merges` would
 * miss the qualifying one-parent commits. A failed/malformed association
 * lookup is unverifiable and therefore fails closed.
 *
 * `stale: true` is the fail-closed outcome; `pending` names the qualifying
 * merge when one is identified, `reason` is set when the lookup is unverifiable.
 */
export function inspectNewerMergeSinceCheckpoint({
  mergeCommit,
  baseBranch,
  cwd,
  repo = null,
  env = process.env,
  resolveCommitPullRequests = resolveCommitPullRequestsFromGitHub,
}: {
  mergeCommit: string;
  baseBranch: string;
  cwd: string;
  repo?: string | null;
  env?: NodeJS.ProcessEnv;
  resolveCommitPullRequests?: (query: AssociationQuery) => unknown;
}): NewerMerge {
  try {
    execFileSync("git", ["fetch", "origin", baseBranch], {
      cwd,
      env: gitEnvNoDirOverrides(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: RETROSPECTIVE_FETCH_TIMEOUT_MS,
    });
  } catch {
    // Best-effort — an already-current local origin/<baseBranch> still works.
  }

  try {
    // `rev-list A..B` also succeeds when A and B belong to unrelated
    // histories. Prove the checkpoint is actually on the configured base
    // before using it as the lower bound; otherwise its discharge claim is
    // unverifiable and must fail closed.
    execFileSync("git", ["merge-base", "--is-ancestor", mergeCommit, `origin/${baseBranch}`], {
      cwd,
      env: gitEnvNoDirOverrides(),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return UNVERIFIABLE_NEWER_MERGE;
  }

  let revisionList;
  try {
    revisionList = execFileSync("git", ["rev-list", "--reverse", `${mergeCommit}..origin/${baseBranch}`], {
      cwd,
      env: gitEnvNoDirOverrides(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // mergeCommit is unresolvable locally — fail closed.
    return UNVERIFIABLE_NEWER_MERGE;
  }

  const candidateCommits = revisionList.trim().split("\n").filter(Boolean);
  for (const commitSha of candidateCommits) {
    let associations;
    try {
      associations = resolveCommitPullRequests({ repo, commitSha, cwd, env });
      if (!Array.isArray(associations)) return UNVERIFIABLE_NEWER_MERGE;
    } catch {
      return UNVERIFIABLE_NEWER_MERGE;
    }

    for (const association of associations) {
      if (!association || typeof association !== "object" || !("merged_at" in association)) {
        return UNVERIFIABLE_NEWER_MERGE;
      }
      const associationState = association.state;
      if (!["OPEN", "CLOSED", "MERGED"].includes(associationState)) return UNVERIFIABLE_NEWER_MERGE;

      const mergedAt = association.merged_at;
      if (mergedAt !== null && !isStrictGitHubRfc3339Timestamp(mergedAt)) {
        return UNVERIFIABLE_NEWER_MERGE;
      }
      const associationBase = association.base?.ref;
      if (
        typeof associationBase !== "string"
        || associationBase.trim() !== associationBase
        || associationBase.length === 0
      ) {
        return UNVERIFIABLE_NEWER_MERGE;
      }
      const mergeCommitSha = association.merge_commit_sha;
      if (associationState === "MERGED") {
        if (
          !mergedAt
          || typeof mergeCommitSha !== "string"
          || mergeCommitSha.trim() !== mergeCommitSha
          || mergeCommitSha.length === 0
        ) return UNVERIFIABLE_NEWER_MERGE;
        if (associationBase === baseBranch && mergeCommitSha === commitSha) {
          if (!Number.isInteger(association.number) || association.number <= 0) {
            return { stale: true, pending: null, reason: "association_number_invalid" };
          }
          return { stale: true, pending: { pr: association.number, mergeCommit: commitSha }, reason: null };
        }
      } else if (mergedAt !== null || (mergeCommitSha !== null && mergeCommitSha !== undefined)) {
        return UNVERIFIABLE_NEWER_MERGE;
      }
    }
  }
  return { stale: false, pending: null, reason: null };
}

/** Boolean form of {@link inspectNewerMergeSinceCheckpoint}. */
export function resolveHasNewerMergeSinceCheckpoint(params: Parameters<typeof inspectNewerMergeSinceCheckpoint>[0]) {
  return inspectNewerMergeSinceCheckpoint(params).stale;
}

/**
 * The one shared retrospective-checkpoint evaluator (RETRO-GATE-FAIL-CLOSED).
 * Startup and merge-pr both call it, so the two gates read the same record
 * through the same repo-root resolution, repo-identity check and
 * qualifying-merge rule. Gated on workflow.requireRetrospective: when unset or
 * false it reads nothing and runs no lookup.
 *
 * `checkpointState` stays `undefined` when not enforced. `pendingRetrospectives`
 * entries are `{ pr, mergeCommit }`; an entry whose merge cannot be identified
 * carries `pr: null, mergeCommit: null` and a machine-readable `reason`.
 *
 * `recordedState` is the state the checkpoint file itself records (lowercased),
 * `unreadable`/`malformed` for a broken file, or null when it is absent; `checkpointState` is the
 * mapped state after the recency check.
 */
export function resolvePendingRetrospectives({ config, cwd, env = process.env, resolveHasNewerMerge = inspectNewerMergeSinceCheckpoint }: {
  config: Parameters<typeof resolveWorkflowConfig>[0];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  resolveHasNewerMerge?: (params: Parameters<typeof inspectNewerMergeSinceCheckpoint>[0]) => NewerMerge | boolean;
}): { checkpointState: string | undefined; recordedState?: string | null; pendingRetrospectives: PendingRetrospective[] } {
  if (resolveWorkflowConfig(config, "requireRetrospective") !== true) {
    return { checkpointState: undefined, pendingRetrospectives: [] };
  }
  const checkpointRepoRoot = resolveCheckpointRepoRoot(cwd);
  const checkpointPath = path.join(checkpointRepoRoot, CHECKPOINT_FILE);
  let durableCheckpoint;
  let checkpointReadFailed = false;
  try {
    durableCheckpoint = JSON.parse(readFileSync(checkpointPath, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") checkpointReadFailed = true;
  }
  // Only a `complete`/`skipped` checkpoint needs a recency check. An
  // unresolvable/absent recorded identity is an unverifiable discharge claim
  // and fails closed exactly like a confirmed newer merge.
  let staleness: NewerMerge = { stale: false, pending: null, reason: null };
  const durableState = typeof durableCheckpoint?.state === "string"
    ? durableCheckpoint.state.trim().toLowerCase()
    : null;
  const identity = normalizeCheckpointCycleIdentity(durableCheckpoint?.identity);
  if (durableState === "complete" || durableState === "skipped") {
    if (identity === null) {
      staleness = { stale: true, pending: null, reason: "checkpoint_identity_missing" };
    } else {
      const currentRepo = detectRepoSlug(checkpointRepoRoot);
      if (!repoSlugEquals(identity.repo, currentRepo)) {
        // A checkpoint for any other repository cannot authorize association
        // lookups or discharge a cycle here.
        staleness = { stale: true, pending: null, reason: "checkpoint_foreign_repo" };
      } else {
        const inspected = resolveHasNewerMerge({
          mergeCommit: identity.mergeCommit,
          baseBranch: resolveBaseBranch(config, { cwd }),
          cwd,
          repo: currentRepo,
          env,
        });
        // Injected seams may still return a bare boolean.
        staleness = typeof inspected === "boolean"
          ? { stale: inspected, pending: null, reason: inspected ? "newer_merge_unidentified" : null }
          : inspected;
      }
    }
  }

  const recordedState = durableState
    ?? (checkpointReadFailed ? "unreadable" : durableCheckpoint === undefined ? null : "malformed");
  const checkpointState = checkpointReadFailed
    ? "missing"
    : resolveCheckpointStateFromArtifact(durableCheckpoint, { hasNewerMergeSinceCheckpoint: staleness.stale });
  if (checkpointState !== "missing") return { checkpointState, recordedState, pendingRetrospectives: [] };

  let entry: PendingRetrospective;
  if (checkpointReadFailed) {
    entry = { pr: null, mergeCommit: null, reason: "checkpoint_unreadable" };
  } else if (durableCheckpoint === null || typeof durableCheckpoint !== "object" || Array.isArray(durableCheckpoint)) {
    entry = { pr: null, mergeCommit: null, reason: "checkpoint_malformed" };
  } else if (durableState === "complete" || durableState === "skipped") {
    if (staleness.pending) {
      entry = { pr: staleness.pending.pr, mergeCommit: staleness.pending.mergeCommit };
    } else if (staleness.stale) {
      entry = { pr: null, mergeCommit: null, reason: staleness.reason ?? "newer_merge_unidentified" };
    } else {
      // complete without fresh-context provenance: the record still names the cycle.
      // A missing identity is always stale above, so `identity` is set here.
      entry = { pr: identity!.prNumber, mergeCommit: identity!.mergeCommit };
    }
  } else if ((durableState === "required" || durableState === "missing") && identity !== null) {
    const foreign = !repoSlugEquals(identity.repo, detectRepoSlug(checkpointRepoRoot));
    entry = foreign
      ? { pr: null, mergeCommit: null, reason: "checkpoint_foreign_repo" }
      : { pr: identity.prNumber, mergeCommit: identity.mergeCommit };
  } else {
    entry = { pr: null, mergeCommit: null, reason: durableState === "required" || durableState === "missing" ? "checkpoint_identity_missing" : "checkpoint_malformed" };
  }
  return { checkpointState, recordedState, pendingRetrospectives: [entry] };
}
