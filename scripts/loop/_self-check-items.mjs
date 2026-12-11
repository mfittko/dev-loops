// The constraint lines and checklist items the implementation brief emits (PRE-PR-DEVELOPER-SELF-CHECK).
import { findAngleEntry, loadDevLoopConfig, resolveGateAngles, resolveGateAnglesDynamic } from "@dev-loops/core/config";

export const ANGLE_ID_PREFIX = "angle:";
export const MAX_ANGLE_LINES = 8;
export const ANGLE_LINE_MAX = 200;

// The developer's last writing step before hand-back, not a separate review pass.
export const FINAL_STEP_CHECKLIST_IDS = Object.freeze(["P2", "CS1", "CS2"]);

// The angle names the draft_gate selects for `paths`. Path-only (no diffOutput): content-triggered angles, such as the security-seam threat-model override, are not selected, unlike the gate.
async function selectedAngleNames(config, paths) {
  const diff = { nameStatusOutput: paths.map((p) => `M\t${p}`).join("\n") };
  return (await resolveGateAnglesDynamic(config, "draft", { diff })).recommendedAngles ?? resolveGateAngles(config, "draft") ?? [];
}

/** The `developer-checklist` lines of the draft_gate angles selected for `paths`, in config order, as { id, angle, check, finalStep? }; at most 19 with the shipped defaults. Falls back to the shipped defaults when the .devloops layer does not load. A duplicate id across selected angles is a config error: empty. */
export async function resolveChecklistItems(root, paths, { config: loaded } = {}) {
  try {
    const config = loaded ?? (await loadDevLoopConfig({ repoRoot: root })).config;
    const selected = new Set(await selectedAngleNames(config, paths));
    const items = (config.gates?.draft?.angles ?? []).filter((entry) => selected.has(entry.name)).flatMap((entry) => (entry["developer-checklist"] ?? []).map((line) => {
      const split = line.indexOf(": ");
      const id = line.slice(0, split);
      return { id, angle: entry.name, check: line.slice(split + 2), ...(FINAL_STEP_CHECKLIST_IDS.includes(id) ? { finalStep: true } : {}) };
    }));
    const dup = items.find((item, i) => items.findIndex((other) => other.id === item.id) !== i);
    if (dup) throw new Error(`duplicate developer-checklist id ${dup.id} (angle ${dup.angle})`);
    return items;
  } catch { return []; }
}

/** One sentence of an angle prompt, capped: deterministic condensation of the prompt the gate reviewers get. */
export function condenseAnglePrompt(prompt, angle) {
  const text = typeof prompt === "string" ? prompt.replace(/\s+/gu, " ").trim() : "";
  if (!text) return `Apply the ${angle} review angle while writing.`;
  const end = [...text.matchAll(/[.!?](?=\s|$)/gu)].find((m) => !/(?:^|[\s(])(?:e\.g|i\.e|etc)$/iu.test(text.slice(0, m.index)));
  const first = end ? text.slice(0, end.index + 1) : text;
  return first.length > ANGLE_LINE_MAX ? `${first.slice(0, ANGLE_LINE_MAX - 3)}...` : first;
}

/** The draft_gate angles for `paths`, each with its condensed constraint line; falls back to the shipped defaults when the .devloops layer does not load. */
export async function resolveSelfCheckAngles(root, paths, { config: loaded } = {}) {
  try {
    const config = loaded ?? (await loadDevLoopConfig({ repoRoot: root })).config;
    const names = await selectedAngleNames(config, paths);
    return names.slice(0, MAX_ANGLE_LINES).map((angle) => ({ id: `${ANGLE_ID_PREFIX}${angle}`, angle, constraint: condenseAnglePrompt(findAngleEntry(config, angle)?.prompt, angle) })); // the raw entry prompt: the rendered one ends in the checklist block
  } catch { return []; }
}
