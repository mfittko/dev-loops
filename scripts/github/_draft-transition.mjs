// The draft<->ready flips plus the coordination snapshot delete, used by reconcile-draft-gate.mjs
// (the manual/CI recovery CLI), upsert-checkpoint-verdict.mjs's in-process self-heal transition
// (postDraftGateViaDraftTransition, #891), convert-to-draft.mjs and ready-for-review.mjs.
//
// Deliberately its own module with NO dependency on any caller: previously
// upsert-checkpoint-verdict.mjs reached these via a dynamic `import("./reconcile-
// draft-gate.mjs")`, and reconcile-draft-gate.mjs statically imports
// upsertCheckpointVerdict from upsert-checkpoint-verdict.mjs — a circular module
// reference. When upsert-checkpoint-verdict.mjs is the CLI entry point (running
// under its own top-level `await main()`), that dynamic import of a module which
// circularly re-imports the still-evaluating entry module deadlocks Node's ESM
// module linker: the import() promise never settles, main() never returns, and
// the process eventually exits 13 with "Detected unsettled top-level await"
// (issue #1455) — silently, without posting the gate verdict. Breaking the cycle
// by extracting the shared mutations here (every caller imports the shared flips
// statically, with no back-reference) removes the deadlock at its source instead
// of working around it with retries or a load timeout.
import { convertPullRequestToDraft, markPullRequestReady } from "@dev-loops/core/github/pr-writes";
import { runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { deletePrGateCoordinationSnapshot } from "../loop/detect-pr-gate-coordination-state.mjs";
export async function convertPrToDraft({ repo, pr }, { env, ghCommand, runChild = defaultRunChild, repoRoot, coordinationSnapshotRoot }) {
  const result = await convertPullRequestToDraft({ repo, pr }, { env, ghCommand, runChild });
  if (!result.alreadyDraft) {
    // The snapshot recorded the pre-flip draft state; the next reader must load fresh.
    await deletePrGateCoordinationSnapshot({ repo, pr }, { repoRoot, runChild, coordinationSnapshotRoot });
  }
  return result;
}
export async function markPrReady({ repo, pr }, { env, ghCommand, runChild = defaultRunChild, repoRoot, coordinationSnapshotRoot }) {
  await markPullRequestReady({ repo, pr }, { env, ghCommand, runChild });
  await deletePrGateCoordinationSnapshot({ repo, pr }, { repoRoot, runChild, coordinationSnapshotRoot });
  return true;
}
