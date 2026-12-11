/**
 * The one role-template builder (ADR 2482), extracted from `buildGateRunbook` (scripts/loop/gate-runbook.mjs).
 *
 * A template is the generic, run-value-free text of one role. The builder keeps the runbook's three
 * fail-closed checks: every doc in `docs` exists under `docsDir` (`contract_missing`), every rule ID the
 * render names carries a rule marker in `docsDir` (`rule_unresolved`) and every pinned phrase is still in the
 * joined doc text (`contract_drift`). A role registers its builder with `registerRoleTemplate`; the lookup
 * form of `pull-work-order.mjs --role <role>` runs it from the checkout it runs in.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const RULE_ID_PATTERN = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}\b/g;

/** Rule IDs `text` names. */
export const ruleIdsIn = (text) => [...new Set(text.match(RULE_ID_PATTERN) ?? [])].sort();

const refuse = (reason, error, recovery) => ({ ok: false, refused: true, reason, error, recovery });

/** Rule IDs that carry a `<!-- rule: ID -->` marker in any doc under `docsDir`. */
function markedRuleIds(docsDir) {
  const ids = new Set();
  for (const file of readdirSync(docsDir).filter((name) => name.endsWith(".md"))) {
    for (const match of readFileSync(path.join(docsDir, file), "utf8").matchAll(/<!--\s*rule:\s*([A-Z0-9-]+)\s*-->/g)) ids.add(match[1]);
  }
  return ids;
}

/**
 * Build one template. `render(dir)` returns the text for the docs directory `dir`. `subject`, `artifact`,
 * `source` and `rerun` only word the refusals ("The <subject> contract is missing", "The <artifact> names
 * rule IDs", "update <source>", "<rerun>"). Returns `{ ok: true, text }` or a refusal
 * `{ ok: false, refused: true, reason, error, recovery }`.
 */
export function buildRoleTemplate({ docsDir, docs, pins, render, subject, artifact, source, rerun }) {
  const files = docs.map((file) => path.join(docsDir, file));
  const missing = files.find((file) => !existsSync(file));
  if (missing) {
    return refuse("contract_missing", `The ${subject} contract is missing: ${missing}`, `operator: reinstall the dev-loops package or restore ${missing} from the dev-loops source checkout, ${rerun}`);
  }
  const marked = markedRuleIds(docsDir);
  // Scan a placeholder-path render: an uppercase hyphenated directory name is not a rule ID.
  const unresolved = ruleIdsIn(render("docs")).filter((id) => !marked.has(id));
  if (unresolved.length > 0) {
    return refuse("rule_unresolved", `The ${artifact} names rule IDs with no rule marker in ${docsDir}: ${unresolved.join(", ")}`, `operator: reinstall the dev-loops package, or fix the source: add the rule marker for ${unresolved[0]} under ${docsDir} or update ${source} to the current rule ID, ${rerun}`);
  }
  const text = files.map((file) => readFileSync(file, "utf8")).join("\n");
  const drifted = pins.map(([pin]) => pin).filter((pin) => !text.includes(pin));
  if (drifted.length > 0) {
    return refuse("contract_drift", `The ${subject} docs no longer hold pinned phrases the ${artifact} projects: ${drifted.join(" | ")}`, `operator: reinstall the dev-loops package, or fix the source: update ${source} to the current contract text for ${drifted[0]}, ${rerun}`);
  }
  return { ok: true, text: render(docsDir) };
}

const ROLE_TEMPLATES = new Map();

/** Register the builder of one role's template: `build() -> { ok: true, text } | refusal`. */
export const registerRoleTemplate = (role, build) => ROLE_TEMPLATES.set(role, build);

/** The registered builder of `role`, or undefined when the role has no template source yet. */
export const roleTemplateBuilder = (role) => ROLE_TEMPLATES.get(role);

/** Drop the builder of `role`, so a test restores the registry it changed. */
export const unregisterRoleTemplate = (role) => ROLE_TEMPLATES.delete(role);
