// The wait for the Gate evidence run of the merge command. Gate logic: a protected path (HOOK-DIFF-ASK-APPROVAL).
import "@dev-loops/core/config/gh-settings"; // gh throttle pacing for the run-list read
import { readWorkflowFileRuns }from "@dev-loops/core/github/ci-reads";

const GATE_EVIDENCE_WORKFLOW = "gate-evidence.yml";
export const GATE_EVIDENCE_POLL_MS = 15_000;
// 540 s: the caller's tool timeout (the Bash tool allows 600 s at most) must cover the wait plus the rest of the merge.
export const GATE_EVIDENCE_TIMEOUT_MS = 540_000;
const GATE_EVIDENCE_MIN_READ_MS = 5_000;
const GATE_EVIDENCE_OK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

export interface GateRunRefusal { kind: "failed" | "active" | "head_changed"; runId?: number; conclusion?: string; detail: string }
type Run = Awaited<ReturnType<typeof readWorkflowFileRuns>>[number];
export interface EvidenceRunRuntime {
  env: NodeJS.ProcessEnv;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  intervalMs: number;
  timeoutMs: number;
  stderr?: { write?: (text: string) => unknown };
}

// The runs, "none" for a repo without the workflow (nothing to wait for), "timed_out" (the deadline passed) or
// "request_timed_out" (the client's own limit for one request ended the read). Every other error is thrown (fail closed).
async function readRuns({ repo, headSha }: { repo: string; headSha: string }, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Run[] | "none" | "timed_out" | "request_timed_out"> {
  const signal = AbortSignal.timeout(timeoutMs);
  // The client can outlast its signal in a retry delay, so the read is raced against it.
  const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    return await Promise.race([readWorkflowFileRuns({ repo, workflow: GATE_EVIDENCE_WORKFLOW, headSha }, { env, signal }), aborted]);
  } catch (error) {
    if (signal.aborted) return "timed_out";
    if ((error as { cause?: { name?: string } }).cause?.name === "TimeoutError") return "request_timed_out";
    if ((error as { status?: number }).status === 404) return "none";
    throw error;
  }
}

// Reads the Gate evidence runs of the head with one run list per poll and waits (wall-clock deadline) while any run is
// queued or in progress. A cancelled run never decides: cancellation order follows concurrency-group join order and
// createdAt ties at one second, so only the newest (highest id) NON-cancelled completed run can refuse. When every run is
// cancelled or none exists there is no refusal. A refusal of kind `failed` is one the caller drops when the
// head's `gate-evidence` commit status is `success` (reconcile reports already-success; a failed detector job or a
// cancelled newer run can sit next to a success status). A run that concluded success can still have posted a failure
// status: branch protection blocks it at the merge write.
// shortcut: issue_comment-triggered runs carry the default-branch SHA, so a read by head never lists them and they are
// not waited on; upgrade by listing without the head only if that read stays one call per poll.
// `check` reads once and never sleeps. Each read ends at the remaining deadline or at the client's 60 s request limit,
// so a hung read ends in a timeout refusal.
export async function resolveGateEvidenceRunRefusal(
  { repo, headSha, check }: { repo: string; headSha: string; check: boolean },
  { env, sleep, now, intervalMs, timeoutMs, stderr }: EvidenceRunRuntime,
): Promise<{ refusal: GateRunRefusal | null; waited: boolean; noWorkflow?: true }> {
  const deadline = now() + timeoutMs;
  const newestFirst = (a: Run, b: Run) => Number(b.databaseId) - Number(a.databaseId);
  let waited = false;
  let lastActiveId: number | null = null;
  for (;;) {
    // The last poll starts at the deadline, so it keeps a usable bound (never longer than the whole wait).
    const runs = await readRuns({ repo, headSha }, env, Math.max(deadline - now(), Math.min(GATE_EVIDENCE_MIN_READ_MS, timeoutMs)));
    if (runs === "none") return { refusal: null, waited, noWorkflow: true };
    if (runs === "timed_out" || runs === "request_timed_out") {
      const limit = runs === "timed_out" ? `after ${Math.round(timeoutMs / 1000)}s` : "at the 60 s request limit";
      return { refusal: { kind: "active", runId: lastActiveId ?? undefined, detail: `the Gate evidence run read for head ${headSha} timed out ${limit}${lastActiveId === null ? "" : ` (last active run ${lastActiveId})`}` }, waited };
    }
    // A missing status counts as active-unknown: it waits until the deadline, then refuses with that status named.
    const active = runs.filter((r) => r.status !== "completed").sort(newestFirst)[0];
    if (active === undefined) {
      const decided = runs.filter((r) => r.conclusion !== "cancelled").sort(newestFirst)[0];
      if (decided === undefined || GATE_EVIDENCE_OK_CONCLUSIONS.has(decided.conclusion)) return { refusal: null, waited };
      return { refusal: { kind: "failed", runId: decided.databaseId, conclusion: decided.conclusion || "unknown", detail: `the newest non-cancelled Gate evidence run ${decided.databaseId} for head ${headSha} completed as ${decided.conclusion || "unknown"}` }, waited };
    }
    lastActiveId = active.databaseId;
    const status = typeof active.status === "string" && active.status.length > 0 ? active.status : "an unknown status";
    // Refuse when the next poll would start after the deadline, so a read with latency never runs past the wait.
    if (check || now() + intervalMs > deadline) {
      return { refusal: { kind: "active", runId: active.databaseId, detail: `Gate evidence run ${active.databaseId} for head ${headSha} is still ${status}${check ? " (--check does not wait)" : ` after ${Math.round(timeoutMs / 1000)}s`}` }, waited };
    }
    if (!waited) stderr?.write?.(`merge-pr: waiting for Gate evidence run ${active.databaseId} (up to ${Math.round(timeoutMs / 1000)}s)\n`);
    waited = true;
    await sleep(intervalMs);
  }
}

// The one next action of a gate_evidence_run refusal; the refusal reason and the `recovery` field carry this same text.
// `statusState` is the head's `gate-evidence` commit status: reconcile takes the run id only from that status, so with none
// it has no run to re-fire and the refusal names the failed run itself.
export function gateEvidenceRunRecovery(refusal: GateRunRefusal, { repo, pr, statusState }: { repo: string; pr: number; statusState: string }) {
  if (refusal.kind === "head_changed") return "call merge-pr again to re-gate the new head";
  if (refusal.kind === "active") return refusal.runId === undefined ? "call merge-pr again" : "wait for it to complete, then call merge-pr again";
  if (statusState === "none") {
    // GitHub rejects a rerun of a startup_failure run, and the approve endpoint covers public-fork runs only.
    const newRun = "start a new run with a gate-verdict event for the head (the lost-run recovery in skills/docs/merge-preconditions.md)";
    let act = `rerun it with \`gh run rerun ${refusal.runId} --repo ${repo}\``;
    if (refusal.conclusion === "startup_failure") act = `the run cannot be rerun, so ${newRun}`;
    else if (refusal.conclusion === "action_required") act = `approve a public-fork run with \`gh api -X POST repos/${repo}/actions/runs/${refusal.runId}/approve\`, or otherwise ${newRun}`;
    return `${act}, then call merge-pr again (the head has no gate-evidence status, so reconcile has no run to re-fire)`;
  }
  return `run \`dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo ${repo} --pr ${pr}\` (it re-fires the run when the evidence is satisfied; when it reports evidence-not-satisfied-fail-closed, run merge-pr with --check and fix the other failures it lists), then call merge-pr again`;
}
