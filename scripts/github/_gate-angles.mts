/** The angle resolution of one head: the facts it reads and the one dynamic resolution call. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ConfigInput } from "@dev-loops/core/config";
import { viewPr } from "@dev-loops/core/github/pr-reads";
import { resolveGateAnglesDynamic } from "@dev-loops/core/loop/gate-angle-selection";
import { GATE_FULL_LABEL } from "@dev-loops/core/loop/gate-dispatch-policy";
import "../_cli-primitives.mts"; // loads config/gh-settings for the gh throttle of the label read
import { buildGateContextPath, mapGateToConfigKey } from "./_gate-artifact-paths.mts";
import { SECOND_MODEL_LABEL } from "./_second-model-review.mts";

type Config = NonNullable<ConfigInput>;
export type SizeOutcome = { wholeLogicLoc?: number } | null;
export type Diff = { nameStatusOutput: string; diffOutput?: string };
/** `evaluatePrSizeBudget`; the caller passes it, because a library module imports no command. */
export type EvaluateSize = (range: { base: string; head: string; repoRoot: string }) => SizeOutcome | Promise<SizeOutcome>;

// SECURITY_SENSITIVE_SEAM override scope: a draft round, or a pre_approval round
// at a head where no draft_gate round ran threat-model (its gate-context
// artifact is missing, unreadable, or does not list threat-model).
export async function seamFirstRoundFor({ gate, repo, pr, headSha, tmpRoot }: { gate: string; repo: string; pr: number | string; headSha: string; tmpRoot?: string }, repoRoot: string) {
  if (gate === "draft_gate") return true;
  if (gate !== "pre_approval_gate") return false;
  try {
    const draftPath = buildGateContextPath({ repo, pr, gate: "draft_gate", headSha, tmpRoot: tmpRoot || "tmp" });
    const { resolvedAngles } = JSON.parse(await readFile(path.resolve(repoRoot, draftPath), "utf8"));
    return !(Array.isArray(resolvedAngles) && resolvedAngles.includes("threat-model"));
  } catch {
    return true;
  }
}

const FULL_LABEL_READ_TIMEOUT_MS = 30_000;

/**
 * The live PR's gate:full label, shared by the context builder and the carry-forward resolver so both resolve the same angles.
 * `secondModelLabel` is present only on a PR that carries gate:adversarial; the dispatch resolver reads it.
 * Any failure of the bounded read (GitHub, login, timeout) fails closed to labelled (`error` carries the cause); only a programming error (TypeError, ReferenceError, RangeError) propagates.
 */
export async function readFullLabel({ repo, pr }: { repo: string; pr: number }): Promise<{ fullLabel: boolean; secondModelLabel?: boolean; error?: unknown }> {
  try {
    const { pr: view } = await viewPr({ repo, pr, fields: "labels" }, { signal: AbortSignal.timeout(FULL_LABEL_READ_TIMEOUT_MS) });
    const has = (wanted: string) => Array.isArray(view?.labels) && view.labels.some((label: { name?: string } | string) => ((label as { name?: string })?.name ?? label) === wanted);
    return { fullLabel: has(GATE_FULL_LABEL), ...(has(SECOND_MODEL_LABEL) ? { secondModelLabel: true } : {}) };
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) throw error;
    return { fullLabel: true, error };
  }
}

/** The size-budget outcome of the base diff; it fails closed to null, which checkFloors treats as ambiguous. */
export async function readSizeOutcome({ base, repoRoot, head = "HEAD" }: { base: string; repoRoot: string; head?: string }, { evaluateSize }: { evaluateSize: EvaluateSize }): Promise<SizeOutcome> {
  try {
    return await evaluateSize({ base, head, repoRoot });
  } catch {
    return null;
  }
}

/** The dynamic angle resolution of one head: the one call the context builder and the carry-forward resolver both make. */
export async function resolveHeadAngles(config: Config, gate: string, { diff, fullLabel, sizeOutcome, checkFloors, explicitAngles, seamInput }: { diff?: Diff | null; fullLabel?: boolean; sizeOutcome?: SizeOutcome; checkFloors?: boolean; explicitAngles?: string[]; seamInput: { gate: string; repo: string; pr: number | string; headSha: string; tmpRoot?: string } }, repoRoot: string) {
  return resolveGateAnglesDynamic(config, mapGateToConfigKey(gate), {
    diff, hasFullLabel: fullLabel === true, checkFloors, sizeOutcome, explicitAngles, seamFirstRound: await seamFirstRoundFor(seamInput, repoRoot),
  });
}
