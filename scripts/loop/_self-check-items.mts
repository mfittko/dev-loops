import { spawnSync } from "node:child_process";
import { CATEGORY_ANGLE_MAP, resolveGateConfig } from "@dev-loops/core/config";
import { resolveGateAngleContract } from "@dev-loops/core/loop/gate-dispatch-policy";
import { WorkOrderRefusal } from "../github/_work-order-protocol.mts";
import { captureDiffFromBase, resolveBaseBranch } from "../lib/git-delta.mts";
import { readSizeOutcome, resolveHeadAngles, type EvaluateSize } from "../github/_gate-angles.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { LIFECYCLE_GATES, LIFECYCLE_SETTINGS_KEYS } from "@dev-loops/core/loop/gates";

const CONTENT_TRIGGERS = {
  COMMENT_ONLY: "all changed lines are non-logic changes in a hunk-classified diff",
  LOGIC_CHANGE: "a hunk contains a logic change",
  SECURITY_SENSITIVE_SEAM: "a changed code line touches a security-sensitive browser, process, network or filesystem seam",
};

/** Snapshot the same committed scope and size input as the gate, at the order's pinned head. */
export async function readImplementationAngleDiff(config: any, { repoRoot, baseRefName, head, evaluateSize }: { repoRoot: string; baseRefName?: string | null; head: string; evaluateSize: EvaluateSize }) {
  const env = gitEnvNoDirOverrides();
  const branch = baseRefName ?? resolveBaseBranch(config, { cwd: repoRoot, env, timeout: 10_000 });
  for (const prefix of ["refs/remotes/origin/", "refs/heads/"]) {
    const probe = spawnSync("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${prefix}${branch}^{commit}`], {
      cwd: repoRoot, env, encoding: "utf8", timeout: 10_000,
    });
    if (probe.error) throw probe.error;
    if (probe.status === 1) continue;
    if (probe.status !== 0) throw new Error(`cannot resolve review angle base ${branch}: ${probe.stderr.trim()}`);
    const base = probe.stdout.trim();
    let diff;
    try { diff = captureDiffFromBase(base, { repoRoot, head }); }
    catch (error: any) {
      throw new WorkOrderRefusal("implementation_diff_unavailable", error.message, false, "fetch the base and head into the authorized checkout, then emit the work order again");
    }
    return diff.nameStatusOutput.trim() ? { diff, sizeOutcome: await readSizeOutcome({ base, repoRoot, head }, { evaluateSize }), checkFloors: true } : {};
  }
  if (baseRefName) throw new WorkOrderRefusal("implementation_diff_unavailable", `cannot resolve review angle base ${branch}`, false, "fetch the PR base into the authorized checkout, then emit the work order again");
  return {};
}

type HeadFacts = Parameters<typeof resolveHeadAngles>[2];

/** The gate's two angle sets, with content-dependent criteria called out when scope is forecast. */
export async function resolveImplementationAngles(config: any, { diff, plannedPaths = [], seamInput, ...facts }: Omit<HeadFacts, "seamInput"> & { plannedPaths?: string[]; seamInput?: Partial<HeadFacts["seamInput"]> }, repoRoot: string) {
  const angleDiff = diff ?? { nameStatusOutput: plannedPaths.map((file) => `M\t${file}`).join("\n") };
  const [draft, preApproval] = await Promise.all(LIFECYCLE_GATES.map(async (gate): Promise<string[]> =>
    // cast: a planned change can have no PR; `seamFirstRoundFor` catches the failed read and returns true.
    (await resolveHeadAngles(config, gate, { ...facts, diff: angleDiff, seamInput: { ...seamInput, gate } as HeadFacts["seamInput"] }, repoRoot)).recommendedAngles ?? []));
  const selection = { draft_gate: draft, pre_approval_gate: preApproval };
  if (diff) return selection;

  const selected = new Set([...draft!, ...preApproval!]); // cast: `Promise.all` keeps both entries.
  const conditional = new Map<string, string[]>();
  const add = (angle: string, category: string) => {
    if (!selected.has(angle)) conditional.set(angle, [...new Set([...(conditional.get(angle) ?? []), category])]);
  };
  // These categories require hunk content. File-kind and prose triggers are already in the path-only resolver input.
  for (const gate of LIFECYCLE_SETTINGS_KEYS) {
    const { pool } = resolveGateAngleContract(config, gate);
    for (const category of Object.keys(CONTENT_TRIGGERS)) {
      for (const angle of CATEGORY_ANGLE_MAP[category]) {
        if (pool?.includes(angle)) add(angle, category);
      }
    }
    for (const [angle, { categories }] of Object.entries(resolveGateConfig(config, gate).angleCategoryBindings)) {
      if (!pool?.includes(angle)) continue;
      for (const category of categories) {
        if (Object.hasOwn(CONTENT_TRIGGERS, category)) add(angle, category);
      }
    }
  }
  return {
    ...selection,
    conditional: [...conditional.keys()].sort().map((angle) => ({
      // cast: the keys come from the map, and each category is a key of `CONTENT_TRIGGERS`.
      angle, triggers: conditional.get(angle)!.map((category) => `${category}: ${CONTENT_TRIGGERS[category as keyof typeof CONTENT_TRIGGERS]}`),
    })),
  };
}
