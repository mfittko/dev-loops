import { readFile } from "node:fs/promises";
import { parseJsonText } from "../_core-helpers.mts";
import { autoDetectSnapshot as autoDetectCopilotSnapshot } from "./detect-copilot-loop-state.mts";
import { autoDetectReviewerSnapshot } from "./detect-reviewer-loop-state.mts";
import {
  interpretLoopState,
  normalizeSnapshot as normalizeCopilotSnapshot,
} from "@dev-loops/core/loop/copilot-loop-state";
import {
  interpretReviewerLoopState,
  normalizeReviewerSnapshot,
} from "@dev-loops/core/loop/reviewer-loop-state";
import { loadDevLoopConfigStrict, resolveRefinement } from "@dev-loops/core/config";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
export async function loadCopilotEvidence({ repo, pr, copilotInputPath }: { repo: string; pr: number; copilotInputPath?: string }, { env = process.env, ghCommand = "gh" } = {}) {
  let snapshot;
  if (copilotInputPath !== undefined) {
    const text = await readFile(copilotInputPath, "utf8");
    snapshot = normalizeCopilotSnapshot(parseJsonText(text));
  } else {
    // cast (both detector calls): the detectors are untyped commands, and their missing inputs are optional.
    snapshot = await autoDetectCopilotSnapshot({ repo, pr } as Parameters<typeof autoDetectCopilotSnapshot>[0], { env, ghCommand });
  }
  // Resolve the interpreter refinement config so the loop-state interpretation
  // honors gates.preApproval.requireCi:false — outer-loop routes the
  // conductor on this interpretation, so a CI-less repo must not be read as
  // waiting_for_ci here. The interpretation also applies maxCopilotRounds, a
  // gate decision, so a config load error fails closed (config_load_failed).
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) });
  const refinementConfig = resolveRefinement(config);
  return { snapshot, interpretation: interpretLoopState(snapshot, refinementConfig), refinementConfig };
}
export async function loadReviewerEvidence({ repo, pr, reviewerLogin, reviewerInputPath }: { repo: string; pr: number; reviewerLogin?: string; reviewerInputPath?: string }, { env = process.env, ghCommand = "gh" } = {}) {
  let snapshot;
  if (reviewerInputPath !== undefined) {
    const text = await readFile(reviewerInputPath, "utf8");
    snapshot = normalizeReviewerSnapshot(parseJsonText(text));
  } else {
    // cast: the detector has no option types yet; its slice adds them.
    snapshot = await autoDetectReviewerSnapshot({ repo, pr, reviewerLogin } as Parameters<typeof autoDetectReviewerSnapshot>[0], { env, ghCommand });
  }
  return { snapshot, interpretation: interpretReviewerLoopState(snapshot) };
}
