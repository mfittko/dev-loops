/**
 * The one role-template builder (ADR 2482), which replaced the gate runbook builder.
 *
 * A template is the generic, run-value-free text of one role. The builder keeps the runbook's three
 * fail-closed checks: every doc in `docs` exists under `docsDir` (`contract_missing`), every rule ID the
 * render names carries a rule marker in `docsDir` (`rule_unresolved`) and every pinned phrase is still in the
 * joined doc text (`contract_drift`). A role registers its builder with `registerRoleTemplate`; the lookup
 * form of `pull-work-order.mjs --role <role>` runs it from the checkout it runs in.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findAngleEntry } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { WORKER_CONTEXT_ROLES } from "@dev-loops/core/claude/hook-decisions";
import { extractSection } from "@dev-loops/core/loop/markdown-sections";
import { extractRuleDefinitions } from "../lib/rule-text.mts";
import { TOOLCHAIN_ROOT } from "../loop/_repo-root-resolver.mts";
import { CONTRACT_PINS, GATE_DOCS } from "../loop/gate-runbook.mts";
import { SPEC_LINT_FINDING_KINDS } from "../lib/spec-lint-finding-kinds.mts";
import { EMITTED_WORKER_ROLES, REVIEWER_WORK_ORDER_MAX_BYTES, SECTION_CLOSE, SECTION_OPEN, TEMPLATE_WORKER_RULES, WorkOrderRefusal, filterTemplateSections, materializationHash, pointerRoot } from "./_work-order-protocol.mts";

const RULE_ID_PATTERN = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}\b/g;

/** Rule IDs `text` names. */
export const ruleIdsIn = (text: string): string[] => [...new Set<string>(text.match(RULE_ID_PATTERN) ?? [])].sort();

// The refusal scan reads a `recovery` key only after `{` or `,`, so this type uses commas.
type TemplateRefusal = { ok: false, refused: true, reason: string, error: string, recovery: string };
type TemplateResult = { ok: true; text: string } | TemplateRefusal;
/** `config` is the resolved `.devloops` document. */
type TemplateBuilder = (context?: { config?: any }) => TemplateResult;

const refuse = (reason: string, error: string, recovery: string): TemplateRefusal => ({ ok: false, refused: true, reason, error, recovery });

/** Rule IDs that carry a `<!-- rule: ID -->` marker in any doc under `docsDir`. */
function markedRuleIds(docsDir: string) {
  const ids = new Set();
  for (const file of readdirSync(docsDir).filter((name) => name.endsWith(".md"))) {
    for (const match of readFileSync(path.join(docsDir, file), "utf8").matchAll(/<!--\s*rule:\s*([A-Z0-9-]+)\s*-->/g)) ids.add(match[1]);
  }
  return ids;
}

/**
 * Build one template. `render(dir)` returns the text for the docs directory `dir`. `subject`, `artifact`,
 * `source` and `rerun` only word the refusals ("The <subject> contract is missing", "The <artifact> names
 * rule IDs", "update <source>", "<rerun>"). `markedIds` (default: the markers under `docsDir`) is the set of rule IDs a
 * render may name. Returns `{ ok: true, text }` or a refusal
 * `{ ok: false, refused: true, reason, error, recovery }`.
 */
export function buildRoleTemplate({ docsDir, docs, pinDocs, pins, render, subject, artifact, source, rerun, markedIds }: { docsDir: string; docs: readonly string[]; pinDocs?: readonly string[]; pins: readonly (readonly string[])[]; render: (dir: string) => string; subject: string; artifact: string; source: string; rerun: string; markedIds?: Set<string> }): TemplateResult {
  const files = docs.map((file) => path.join(docsDir, file));
  const missing = files.find((file) => !existsSync(file));
  if (missing) {
    return refuse("contract_missing", `The ${subject} contract is missing: ${missing}`, `operator: reinstall the dev-loops package or restore ${missing} from the dev-loops source checkout, ${rerun}`);
  }
  const marked = markedIds ?? markedRuleIds(docsDir);
  // Scan a placeholder-path render: an uppercase hyphenated directory name is not a rule ID.
  const unresolved = ruleIdsIn(render("docs")).filter((id) => !marked.has(id));
  if (unresolved.length > 0) {
    return refuse("rule_unresolved", `The ${artifact} names rule IDs with no rule marker in ${docsDir}: ${unresolved.join(", ")}`, `operator: reinstall the dev-loops package, or fix the source: add the rule marker for ${unresolved[0]} under ${docsDir} or update ${source} to the current rule ID, ${rerun}`);
  }
  // The pins check the contract docs only: `pinDocs` leaves out the role's own source, which may repeat a pinned phrase.
  const text = (pinDocs ?? docs).map((file) => readFileSync(path.join(docsDir, file), "utf8")).join("\n");
  const drifted = pins.map(([pin]) => pin!).filter((pin) => !text.includes(pin)); // cast: each pin row starts with its phrase.
  if (drifted.length > 0) {
    return refuse("contract_drift", `The ${subject} docs no longer hold pinned phrases the ${artifact} projects: ${drifted.join(" | ")}`, `operator: reinstall the dev-loops package, or fix the source: update ${source} to the current contract text for ${drifted[0]}, ${rerun}`);
  }
  return { ok: true, text: render(docsDir) };
}

const ROLE_TEMPLATES = new Map<string, TemplateBuilder>();

/** Register the builder of one role's template: `build() -> { ok: true, text } | refusal`. */
export const registerRoleTemplate = (role: string, build: TemplateBuilder) => ROLE_TEMPLATES.set(role, build);

/** The registered builder of `role`, or undefined when the role has no template source yet. */
export const roleTemplateBuilder = (role: string) => ROLE_TEMPLATES.get(role);

/** Drop the builder of `role`, so a test restores the registry it changed. */
export const unregisterRoleTemplate = (role: string) => ROLE_TEMPLATES.delete(role);

/**
 * The own block of the rule marked at 1-based `line`. A marker with text after it on its line (a list item or table row)
 * owns that text only. A marker alone on its line owns the lines below it, a heading directly below it included, up to the
 * next rule marker, a later heading or a non-blank line indented less than the marker, outside a fence. The block
 * also ends at the first prose paragraph that follows the first paragraph and its directly following list or code fence
 * (a later paragraph needs its own marker), so a role inlines only the text its template names.
 */
export function ruleBlock(content: string, line: number) {
  const lines = content.split(/\r?\n/);
  const marker = lines[line - 1]!; // cast: `line` is the line of a marker found in `content`.
  const inline = marker.replace(/^.*?<!--\s*rule:[^>]*-->/, "").replace(/<!--[\s\S]*?-->/g, "").trim();
  if (inline) return inline;
  const indent = marker.length - marker.trimStart().length;
  const out: string[] = [];
  let fence = "";
  let started = false;
  let headed = false;
  let listy = false; // the block holds a list or code fence, so only an indented line continues it after a blank
  let gap = false;
  for (const text of lines.slice(line)) {
    const trimmed = text.trim();
    const mark = trimmed.match(/^(```|~~~)/)?.[1];
    if (fence !== "") {
      if (mark === fence) fence = "";
    } else if (mark) {
      fence = mark;
      started = listy = true;
      gap = false;
    } else if (trimmed === "") gap = true;
    else {
      const heading = /^#{1,6}\s/.test(trimmed);
      const leading = text.length - text.trimStart().length;
      const item = /^(?:[-*+]|\d+[.)])\s/.test(trimmed);
      if ((heading && (started || headed)) || /<!--\s*rule:/.test(text) || leading < indent) break;
      if (started && gap && !heading && !item && !(listy && leading > indent)) break;
      if (heading) headed = true;
      else started = true;
      if (item) listy = true;
      gap = false;
    }
    out.push(text);
  }
  return out.join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
}

/** Rule ID to its first definition (`{ id, body }`, `body` the whole rule block) in the sorted contract markdown under `packageRoot` (the roots the rule-ownership validator scans). */
function ruleDefinitionsUnder(packageRoot: string) {
  const defs = new Map<string, { id: string; file: string; line: number; body: string }>();
  for (const root of ["skills", "agents", "commands", "docs"]) {
    const dir = path.join(packageRoot, root);
    if (!existsSync(dir)) continue;
    for (const rel of readdirSync(dir, { encoding: "utf8", recursive: true }).filter((name) => name.endsWith(".md")).sort()) {
      const content = readFileSync(path.join(dir, rel), "utf8");
      for (const def of extractRuleDefinitions(content, rel)) if (!defs.has(def.id)) defs.set(def.id, { ...def, body: ruleBlock(content, def.line) });
    }
  }
  return defs;
}

const DEFAULT_DOCS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills/docs");

const IMPLEMENTATION_PROCEDURE = `## Required reads

Use the execution context's \`target.checkout\` and \`target.branch\` for the work. Open the pinned spec, then read the following before the first edit.

- \`<toolchainRoot>/skills/docs/structural-quality.md\`

When the target repository holds \`changes/README.md\`, read it before writing a fragment.

Run targeted tests first (<!-- rule-ref: VALIDATE-TARGETED-FIRST --> \`VALIDATE-TARGETED-FIRST\`). In a dev-loops checkout, run a test file with \`dev-loops-run --repo-root <checkout> scripts/run-bun-test.mjs <file>\`.

## Commit form

\`\`\`text
<type>(<scope>): <summary>

<body>

Refs #<issue>
\`\`\`

- The accepted types are feat, fix, chore, docs, test, refactor, revert, perf, style, ci, build.
- Write issue numbers only in Closes, Fixes or Refs directives. Keep them out of the subject.
- Commit locally and leave the first push to the coordinator after the pre-PR record covers the head.
- Write the failing test first for non-trivial logic under \`LOCAL-TEST-FIRST-COVERAGE\`.

Include your execution identity in the hand-back so the coordinator can verify both receipts.`;

/**
 * The template of a role whose procedure lives in `agents/templates/<role>.md` (ADR 2482): the generic worker rules, the
 * source text, then the full text of every rule the source names, so the brief is complete before work starts. A rule ID that
 * the source marks with `<!-- rule-ref: ID -->` is cite-only: the ID is delivered without its rule body. Only that comment
 * form is cite-only; a `[ID](link)` still inlines. The text
 * holds no run value and no checkout path, so every execution of the role at one revision gets the same bytes.
 */
export function buildSourceTemplate(role: string, { docsDir = DEFAULT_DOCS_DIR } = {}) {
  // The source sits two directories above the docs directory (<package>/agents/templates), so a missing source refuses as `contract_missing`.
  const source = `../../agents/templates/${role}.md`;
  const grill = "../loop-grill/SKILL.md";
  const grillHeading = "Step 2 — Detect gaps";
  const refiner = role === "refiner";
  // The gate coordinator's round procedure names about 35 rules; it reads one on demand with `grep`, so the template inlines none. The pins check the gate docs.
  const gate = role === "gate-coordinator";
  const defs = ruleDefinitionsUnder(path.resolve(docsDir, "../.."));
  const render = (dir: string) => {
    const procedure = readFileSync(path.join(docsDir, source), "utf8").trimEnd();
    const body = WORKER_CONTEXT_ROLES.includes(role) ? `${procedure}\n\n${IMPLEMENTATION_PROCEDURE}` : procedure;
    // The rules the procedure names, with their full text. The unresolved-ID scan (`dir` is "docs") covers the source only: a rule text may mention an ID that no marker defines.
    const cited = new Set([...body.matchAll(/<!--\s*rule-ref:\s*([A-Z][A-Z0-9-]*)\s*-->/g)].map((match) => match[1]));
    // A rule that the source names only inside keyed sections is inlined inside those sections, so a pull prints it only for those keys.
    const sectionRe = new RegExp(`${SECTION_OPEN}([\\s\\S]*?)${SECTION_CLOSE}\\n?`, "g");
    const unkeyed = new Set(ruleIdsIn(body.replace(sectionRe, "")));
    const keysOf = (id: string) => [...new Set([...body.matchAll(sectionRe)].filter((match) => ruleIdsIn(match[2]!).includes(id)).flatMap((match) => match[1]!.split("|")))].sort().join("|"); // cast: the first group of the marker pattern always matches.
    const rules = dir === "docs" || gate ? [] : ruleIdsIn(body).filter((id) => defs.has(id) && !cited.has(id))
      .map((id) => defs.get(id)!).filter((def) => !refiner || def.file !== "templates/refiner.md"); // cast: the filter above keeps defined ids.
    const entry = (def: { id: string; body: string }) => `### ${def.id}\n\n${def.body.trim()}`;
    const inlined = rules.length === 0 ? "" : `\n\n## Rules${rules.map((def) => `\n\n${unkeyed.has(def.id) ? entry(def) : `<!-- section: ${keysOf(def.id)} -->\n${entry(def)}\n<!-- /section -->`}`).join("")}`;
    const gapClasses = refiner && dir !== "docs"
      // cast: the `## ` pin of this heading refuses the build before `render` reads the section of a real docs directory.
      ? extractSection(readFileSync(path.join(docsDir, grill), "utf8"), grillHeading)!.split(/\r?\n/).filter((line) => line.startsWith("|")).join("\n")
      : "";
    const refinement = refiner && dir !== "docs" ? `\n\n## Grill gap classes\n\n${gapClasses}\n\n## Spec-lint findings\n\n${SPEC_LINT_FINDING_KINDS}` : "";
    return `# ${role} role template\n\n${TEMPLATE_WORKER_RULES}\n\n${body}${refinement}${inlined}\n`;
  };
  const docs = refiner ? [source, grill] : gate ? [source, ...GATE_DOCS] : [source];
  const pins = refiner ? [[`## ${grillHeading}`], ["| Gap kind | Detection signal |"]] : gate ? CONTRACT_PINS : [];
  return buildRoleTemplate({ docsDir, docs, pinDocs: refiner || gate ? docs.slice(1) : docs, pins, render, markedIds: new Set(defs.keys()), subject: `${role} template`, artifact: "template", source: `agents/templates/${role}.md`, rerun: "then pull the role template again." });
}

/**
 * The keyed `angle:<name>` sections of every angle the resolved `config` gives a prompt (ADR 2482), sorted by name. Every
 * review context at one revision and config therefore pins one template, and a unit's keys select its own angles.
 */
function configuredAngleNames(config: any): string[] {
  const names = Object.values(config?.gates ?? {}).flatMap((gate: any) => (Array.isArray(gate?.angles) ? gate.angles : [])).map((entry: any) => (typeof entry === "string" ? entry : entry?.name));
  return [...new Set(names.filter((name) => typeof name === "string" && name !== ""))].sort() as string[]; // cast: the filter keeps strings only.
}

const angleSection = (key: string, heading: string, body: string) => `\n<!-- section: ${key} -->\n${heading}\n${body}\n<!-- /section -->\n`;

function reviewAngleSections(config: any) {
  return configuredAngleNames(config).flatMap((angle) => {
    const { persona, prompt } = resolveReviewerRole(config, angle);
    return typeof prompt === "string" && prompt.trim().length > 0 ? [angleSection(`angle:${angle}`, `### Angle: ${angle} (persona: ${persona})`, prompt)] : [];
  });
}

function implementationAngleSections(config: any, role: string): TemplateResult {
  // The gate can add threat-model to a head even when neither gate lists it.
  const names = [...new Set([...configuredAngleNames(config), "threat-model"])].sort();
  const marker = new RegExp(`${SECTION_OPEN}|${SECTION_CLOSE}`);
  const sections: string[] = [];
  for (const angle of names) {
    const { persona, prompt } = resolveReviewerRole(config, angle);
    const entry = findAngleEntry(config, angle);
    const heading = `### Angle: ${angle} (persona: ${persona})`;
    const checklist = (entry?.["developer-checklist"] ?? []).map((line) => `- ${line}`).join("\n");
    const criteria = [entry?.prompt?.trim().split(/\r?\n[\t ]*\r?\n/u, 1)[0], checklist].filter(Boolean).join("\n\n");
    const full = prompt?.trim() || [entry?.prompt, checklist].filter(Boolean).join("\n\n") || "Apply the angle's reviewer criteria.";
    if (marker.test(`${heading}\n${full}\n${criteria}\n`)) {
      return refuse("role_template_markers_invalid", `configured angle ${JSON.stringify(angle)} uses a reserved role template section marker`, "remove or escape the section marker in the angle configuration, then re-emit the work order or retry the template lookup");
    }
    const key = encodeURIComponent(angle);
    sections.push(angleSection(`angle:${key}`, heading, full), angleSection(`criteria:${key}`, heading, criteria || full));
  }
  sections.push(angleSection("angle-lookup", "### Full angle prompts", `Run \`dev-loops-run --repo-root "<checkout>" scripts/github/pull-work-order.mjs --role ${role}\` for the full text of the angles shown with criteria only. Replace <checkout> with ${role === "fixer" ? "the worktree matching mutationAuthority.branch" : "target.checkout"} from your execution context.`));
  return { ok: true, text: sections.join("") };
}

type AngleSelection = { draft_gate: string[]; pre_approval_gate: string[]; conditional?: { angle: string }[] };

function implementationAngleKeys(role: string, text: string, keys: string[], selection: AngleSelection) {
  const names = [...new Set([...selection.draft_gate, ...selection.pre_approval_gate, ...(selection.conditional ?? []).map(({ angle }) => angle)])].sort();
  const full = names.map((angle) => `angle:${encodeURIComponent(angle)}`);
  // The prompt ceiling applies to angle sections. The separately required role procedure stays intact.
  const procedureBytes = Buffer.byteLength(filterTemplateSections(text, keys));
  const angleBytes = (selected: string[]) => Buffer.byteLength(filterTemplateSections(text, selected)) - procedureBytes;
  const fits = (selected: string[]) => angleBytes(selected) <= REVIEWER_WORK_ORDER_MAX_BYTES;
  if (fits([...keys, ...full])) return [...keys, ...full];
  let selected = [...keys, ...names.map((angle) => `criteria:${encodeURIComponent(angle)}`), "angle-lookup"];
  if (!fits(selected)) {
    throw new WorkOrderRefusal("role_template_angle_budget_exceeded", `the ${role} template's criteria-only angles take ${angleBytes(selected)} bytes, over the ${REVIEWER_WORK_ORDER_MAX_BYTES}-byte angle ceiling`, false, "shorten the configured angle prompts' first paragraphs or developer-checklist lines, then re-emit the work order");
  }
  for (const [index, key] of full.entries()) {
    const next = selected.with(keys.length + index, key);
    if (!fits(next)) break;
    selected = next;
  }
  return selected;
}

for (const role of ["judge", "coordinator", "gate-coordinator"]) registerRoleTemplate(role, () => buildSourceTemplate(role));
for (const role of ["fixer", ...EMITTED_WORKER_ROLES]) registerRoleTemplate(role, ({ config } = {}) => {
  const built = buildSourceTemplate(role);
  if (!built.ok) return built;
  const angles = implementationAngleSections(config, role);
  return angles.ok ? { ok: true, text: built.text + angles.text } : angles;
});
registerRoleTemplate("review", ({ config } = {}) => {
  const built = buildSourceTemplate("review");
  return built.ok ? { ...built, text: built.text + reviewAngleSections(config).join("") } : built;
});

/** The keyed section a harness adds to a pull: only Codex has harness-specific rule text, so Claude and Pi select none. */
export const harnessKeys = (harness: string | null | undefined) => (harness === "codex" ? ["harness:codex"] : []);

/** The named steps of each role: the values a required read's `before` takes (ADR 2482, item 6). */
export const ROLE_STEPS: Readonly<Record<string, string[]>> = Object.freeze({
  review: ["review"], judge: ["judgment"], fixer: ["edit", "push"], coordinator: ["coordinate"], refiner: ["synthesis"], "gate-coordinator": ["round"],
  ...Object.fromEntries(WORKER_CONTEXT_ROLES.map((role: string) => [role, ["edit"]])),
});

/**
 * The emitter-side read rule (ADR 2482, item 6): every required read names the step it must be read before, no path sits in both
 * lists and every suggested path resolves against `root`. Throws a WorkOrderRefusal named `invalid_context_reads`.
 */
export function assertContextReads(role: string | undefined, { requiredReads = [], suggestedReads = [] }: { requiredReads?: { path: string; before?: string }[]; suggestedReads?: { path: string }[] }, root = process.cwd()) {
  const steps = ROLE_STEPS[role!] ?? []; // cast: a missing role has no steps.
  const refuse = (message: string) => { throw new WorkOrderRefusal("invalid_context_reads", `${role} context: ${message}`, false, "operator: correct the context's requiredReads and suggestedReads (a `before` step of the role, no shared path, resolvable suggested paths), then re-run the emitter"); };
  const unplaced = requiredReads.find((read) => !steps.includes(read?.before!)); // cast: a missing `before` is in no list.
  if (unplaced) refuse(`required read ${JSON.stringify(unplaced.path)} needs a \`before\` step of ${steps.join(", ")}`);
  const required = new Set(requiredReads.map((read) => read.path));
  const both = suggestedReads.find((read) => required.has(read.path));
  if (both) refuse(`path ${JSON.stringify(both.path)} is in both the required and the suggested reads`);
  const unresolved = suggestedReads.find((read) => !existsSync(path.resolve(root, read.path)));
  if (unresolved) refuse(`suggested read ${JSON.stringify(unresolved.path)} does not resolve`);
}

/** Refuse a template whose section markers are unbalanced or nested, or a key that no section defines (the filter would drop it silently). */
function assertSectionMarkers(role: string, text: string, keys: string[] = []) {
  // The same marker grammar as the section filter: an opening marker needs its line break.
  let depth = 0;
  for (const [marker] of text.matchAll(new RegExp(`${SECTION_OPEN}|${SECTION_CLOSE}`, "g"))) {
    depth += marker.startsWith("<!-- section") ? 1 : -1;
    if (depth < 0 || depth > 1) break;
  }
  if (depth !== 0) throw new WorkOrderRefusal("role_template_markers_invalid", `the ${role} template has an unbalanced or nested section marker`, false, `operator: fix agents/templates/${role}.md so each \`<!-- section: KEY -->\` line closes with \`<!-- /section -->\` before the next opens, then re-run the emitter`);
  const defined = new Set([...text.matchAll(new RegExp(SECTION_OPEN, "g"))].flatMap(([, key]) => key!.split("|"))); // cast: the group always matches.
  const unknown = keys.find((key) => !defined.has(key));
  if (unknown !== undefined) throw new WorkOrderRefusal("role_template_key_unknown", `the ${role} template defines no section keyed ${JSON.stringify(unknown)}; defined: ${[...defined].sort().join(", ") || "none"}`, false, `operator: pass a key that agents/templates/${role}.md defines, or add that section to the template, then re-run the emitter`);
}

/** The marker and key check of a pin's stored template against `pin.keys`, for an emitter that adds keys to a pin after `pinRoleTemplate` (one unit's keys of a round). */
export const assertPinnedKeys = (pin: { role: string; path: string; keys?: string[] }) => assertSectionMarkers(pin.role, readFileSync(pin.path, "utf8"), pin.keys);

/**
 * Build the template of `role`, store it content-addressed at `<tmpRoot>/role-templates/<role>-<digest>.md` and return the
 * pin for the context: `{ role, path, digest, toolchainRoot, keys?, root? }` (ADR 2482). `keys` name the keyed sections the
 * context selects; `toolchainRoot` is the emitting toolchain, which the template's worker rules resolve contracts against;
 * The resolved `config` supplies the angle catalog.
 * `angleSelection` pins the selected full-prompt or criteria keys for an implementation role.
 * A refusal of the builder throws as a WorkOrderRefusal.
 */
export async function pinRoleTemplate({ role, tmpRoot, keys, config, angleSelection }: { role?: string; tmpRoot: string; keys?: string[]; config?: any; angleSelection?: AngleSelection | null }) {
  // cast (each `role!` below): a missing role has no builder, so it refuses here.
  const build = roleTemplateBuilder(role!);
  if (!build) throw new WorkOrderRefusal("role_template_missing", `role ${role} has no template source yet`, false, `operator: dispatch one of the roles with a template (${[...ROLE_TEMPLATES.keys()].join(", ")}), or register a template source for ${role}`);
  const built = build({ config });
  if (!built.ok) throw new WorkOrderRefusal(built.reason, built.error, false, built.recovery);
  if (angleSelection) keys = implementationAngleKeys(role!, built.text, keys ?? [], angleSelection);
  assertSectionMarkers(role!, built.text, keys);
  const digest = materializationHash(built.text);
  tmpRoot = path.resolve(tmpRoot);
  const file = path.join(tmpRoot, "role-templates", `${role}-${digest.replace(/^sha256:/, "")}.md`);
  if ((await readFile(file, "utf8").catch(() => null)) !== built.text) {
    const temp = `${file}.tmp-${process.pid}`;
    try {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(temp, built.text, "utf8");
      await rename(temp, file);
    } catch (err: any) {
      await rm(temp, { force: true }).catch(() => {}); // best effort: the refusal below names the store failure
      throw new WorkOrderRefusal("role_template_store_failed", `the ${role} template cannot be stored at ${file}: ${err?.code ?? err}`, false, `operator: make ${path.dirname(file)} writable (free space, no file in its place), then re-run the emitter`);
    }
  }
  const root = pointerRoot(tmpRoot);
  return { role, path: file, digest, toolchainRoot: TOOLCHAIN_ROOT, ...(keys ? { keys } : {}), ...(root ? { root } : {}) } as { role: string; path: string; digest: string; toolchainRoot: string; keys?: string[]; root?: string }; // cast: `roleTemplateBuilder` above refuses a missing role.
}
