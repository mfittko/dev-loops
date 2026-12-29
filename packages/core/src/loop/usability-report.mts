// Tester side of the usability study: persona selection, the tester brief and the
// report schema. Pure; scripts/loop/usability-report.mjs does the IO.
import { z } from "zod";
import { judgeCitationIds, testerRubricRules } from "./usability-rule-catalog.mts";

const FIRST_TIME_USER_ID = "first-time-user";

const VIEWPORTS = Object.freeze({
  phone: Object.freeze({ width: 390, height: 844 }),
  desktop: Object.freeze({ width: 1280, height: 800 }),
});

const RUBRIC_POINTS = Object.freeze(["snappy", "selfExplaining", "noRedundancy", "grouping"]);

const ACTIONS = Object.freeze([
  ["reload", "reload the page in the same tab"],
  ["new tab", "open the current URL in a second tab of the same profile"],
  ["relaunch", "close the browser and open it again with the same profile"],
  ["fresh profile", "close the browser, delete the profile directory and open the browser again"],
]);

interface Persona {
  id: string;
  brief?: string;
  device: keyof typeof VIEWPORTS;
}

type Catalog = Parameters<typeof judgeCitationIds>[0];

/**
 * `first-time-user` first (the shipped entry when the list has none), the rest in
 * list order. `limit` only lowers the count.
 */
export function selectStudyPersonas(personas: Persona[], shippedPersonas: Persona[], limit?: number | null) {
  const isFirstTime = (p: Persona) => p.id === FIRST_TIME_USER_ID;
  const first = personas.find(isFirstTime) ?? shippedPersonas.find(isFirstTime);
  if (!first) throw new Error(`the shipped refinement.personas list has no ${FIRST_TIME_USER_ID}`);
  const ordered = [first, ...personas.filter((p) => !isFirstTime(p))];
  const count = limit ?? ordered.length;
  // The judge records its costs, captures and provision files under the name `judge`.
  if (ordered.slice(0, count).some((p) => p.id === "judge")) {
    const recovery = 'rename the "judge" entry in refinement.personas and run brief again';
    throw Object.assign(new Error(`the persona id "judge" is taken by the judge. Recovery: ${recovery}`), { recovery });
  }
  return {
    personas: ordered.slice(0, count).map((p) => ({ ...p, viewport: VIEWPORTS[p.device] })),
    personasNotRun: ordered.slice(count).map((p) => p.id),
  };
}

/** Rubric keys of one task: the four points, then the consumer-app rules. */
export const rubricKeys = (catalog: Catalog) => [...RUBRIC_POINTS, ...testerRubricRules(catalog).map((r) => r.id)];

function exampleReport(personaId: string, tasks: string[], keys: string[]) {
  const rubric = Object.fromEntries(keys.map((key) => [key, { rating: "pass|fail", reason: "why" }]));
  return {
    persona: personaId,
    outcome: "pass|fail",
    tasks: tasks.map((_, i) => ({
      task: i + 1,
      outcome: "pass|fail",
      rubric,
      baseline: { outcome: "pass|fail", rubric, comparison: "better|equal|worse", reason: "why" },
    })),
    friction: [{
      severity: "blocker|major|minor",
      description: "what went wrong",
      quote: "the exact UI text",
      screenshot: "path of the viewport screenshot",
      rule: "a catalog rule ID (or give heuristic instead)",
      heuristic: "a named heuristic",
      environmentOnly: false,
    }],
    hesitations: ["where you stopped to think"],
    worked: ["what worked"],
    environmentNotes: ["setup problems"],
  };
}

/** The whole tester input: persona, goals and rules. It never holds flow steps. */
export function renderTesterBrief({ persona, tasks, catalog, stubs, zoomChecks, driverPath, contractPath, baselineFirst }: {
  persona: Persona & { viewport: { width: number; height: number } };
  tasks: string[];
  catalog: Catalog;
  stubs: string[];
  zoomChecks?: boolean;
  driverPath: string;
  contractPath: string;
  baselineFirst?: boolean;
}): string {
  const [firstBuild, secondBuild] = baselineFirst ? ["baseline", "candidate"] : ["candidate", "baseline"];
  return [
    `# Usability tester: ${persona.id}`,
    "",
    persona.brief,
    `Device: ${persona.device}, viewport ${persona.viewport.width}x${persona.viewport.height}.`,
    "",
    "## Goals",
    "",
    "Reach each goal in the running app. Nobody tells you how.",
    "",
    ...tasks.map((task, i) => `${i + 1}. ${task}`),
    "",
    "## Rules",
    "",
    `Rate each consumer-app rule in the rubric of every task. The prose of each shipped rule is in \`${contractPath}\`.`,
    "",
    ...catalog.map((r) => `- ${r.id}${r.consumerApp ? " (consumer-app rule)" : ""}: ${r.title}`),
    "",
    "## Conduct",
    "",
    "- Learn the app only through the browser. Do not read its source, its .devloops, the PR or the diff.",
    `- Drive the browser with \`openUsabilityTester\`, the export of \`${driverPath}\`.`,
    "- Report every hesitation, misreading and annoyance. Put every one into friction with a severity, and use hesitations only to list the places where you stopped to think. Never praise or soften.",
    "- Read your own screenshot before each decision. A visibility claim rests on a viewport screenshot.",
    `- Run every goal on the ${firstBuild} build first and on the ${secondBuild} build second, and compare them.`,
    "- friction, hesitations and worked describe the candidate build; a problem of the baseline build goes into the baseline reason of its task. When you find no way to a goal on the baseline build, set the baseline outcome and each baseline rating of that task to fail with the reason 'found no way to this goal on the baseline'.",
    "- Use synthetic credentials only.",
    ...(zoomChecks ? ["- Also capture the main screens of the candidate build with captureZoom200 and captureRootFont200."] : []),
    "",
    "## Action words",
    "",
    ...ACTIONS.map(([word, meaning]) => `- ${word}: ${meaning}.`),
    "",
    "## Stub services",
    "",
    ...(stubs.length
      ? ["These services are stubs. Set environmentOnly to true on a failure that only a stub causes.", "", ...stubs.map((s) => `- ${s}`)]
      : ["None declared."]),
    "",
    "## Report",
    "",
    "Return one JSON object in this shape and no other text. Do not write it to a file.",
    "",
    "```json",
    JSON.stringify(exampleReport(persona.id, tasks, rubricKeys(catalog)), null, 2),
    "```",
    "",
  ].join("\n");
}

const text = z.string().trim().min(1);
const passFail = z.enum(["pass", "fail"]);

function reportSchema({ persona, taskCount, keys, ruleIds }: { persona: string; taskCount: number; keys: string[]; ruleIds: string[] }) {
  const rubric = z.strictObject(Object.fromEntries(keys.map((key) => [key, z.strictObject({ rating: passFail, reason: text })])));
  const task = z.strictObject({
    task: z.number().int(),
    outcome: passFail,
    rubric,
    baseline: z.strictObject({ outcome: passFail, rubric, comparison: z.enum(["better", "equal", "worse"]), reason: text }),
  });
  const friction = z.strictObject({
    severity: z.enum(["blocker", "major", "minor"]),
    description: text,
    quote: text,
    screenshot: text,
    rule: z.enum(ruleIds).optional(),
    heuristic: text.optional(),
    environmentOnly: z.boolean(),
  }).refine((f) => f.rule !== undefined || f.heuristic !== undefined, { message: "name a rule or a heuristic" });
  return z.strictObject({
    persona: z.literal(persona),
    outcome: passFail,
    tasks: z.array(task).length(taskCount).refine((list) => list.every((t, i) => t.task === i + 1), { message: "tasks must be numbered 1 to n in goal order" }),
    friction: z.array(friction),
    hesitations: z.array(text),
    worked: z.array(text),
    environmentNotes: z.array(text),
  });
}

/** The parsed value, or a throw that names every failing field. */
export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown, what: string, recovery: string): z.infer<S> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; ");
  throw Object.assign(new Error(`${what} does not match the schema: ${issues}. Recovery: ${recovery}`), { recovery });
}

/** The parsed report, or a throw that names every failing field. */
export function parseTesterReport(report: unknown, { persona, taskCount, catalog }: { persona: string; taskCount: number; catalog: Catalog }) {
  return parseOrThrow(
    reportSchema({ persona, taskCount, keys: rubricKeys(catalog), ruleIds: judgeCitationIds(catalog) }),
    report,
    `the report of ${persona}`,
    "have the tester return the report again with these fields fixed, then run write again",
  );
}
