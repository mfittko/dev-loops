// Judge side of the usability study: the judge brief, the judge output schema,
// the cost schema and the spike text. Pure; scripts/loop/usability-judge.mjs does the IO.
import { z } from "zod";
import { stripFencedCode } from "./markdown-sections.mts";
import { parseOrThrow } from "./usability-report.mts";
import { judgeCitationIds } from "./usability-rule-catalog.mts";

const SEVERITIES = Object.freeze(["blocker", "major", "minor"]);

type Catalog = Parameters<typeof judgeCitationIds>[0];

/** The spike files of the `Design spike:` lines outside code fences. The hold writer and startup share it. */
export const designSpikeFiles = (body?: string | null) =>
  [...stripFencedCode(body ?? "").matchAll(/^Design spike:[ \t]*(.*?)[ \t]*$/gm)].map((match) => match[1]);

function exampleOutput(personaId: string, taskCount: number) {
  return {
    findings: [{
      id: "f1",
      description: "what goes wrong",
      severity: "blocker|major|minor",
      testers: [personaId],
      rule: "a catalog rule ID (or give heuristic instead)",
      heuristic: "a named heuristic",
      state: "confirmed|plausible|rejected",
      confirmedBy: "screenshot|recheck (only for state confirmed)",
      screenshot: "path of the viewport screenshot",
      disputed: false,
      recheck: "what you did in the running app and what you saw",
      reason: "why this state",
    }],
    clusters: [{
      id: "c1",
      title: "one problem",
      findings: ["f1"],
      route: { kind: "existing-issue|extend-issue|new-issue|redesign-spike|deferred" },
    }],
    tasks: Array.from({ length: taskCount }, (_, i) => ({ task: i + 1, comparison: "better|equal|worse", reason: "why" })),
  };
}

/** The whole judge input: goals, the rule catalog, the tester reports and the output shape. */
export function renderJudgeBrief({ flow, tasks, catalog, personas, stubs = [], driverPath, contractPath }: {
  flow: string;
  tasks: string[];
  catalog: Catalog;
  personas: { id: string; device: string; viewport: { width: number; height: number }; reportPath: string }[];
  stubs?: string[];
  driverPath: string;
  contractPath: string;
}): string {
  return [
    `# Usability judge: ${flow}`,
    "",
    "You judge the reports of persona testers. Verify, merge, cluster and route their findings.",
    "",
    "## Goals",
    "",
    ...tasks.map((task, i) => `${i + 1}. ${task}`),
    "",
    "## Rules",
    "",
    `Every finding names a heuristic or a rule ID of this catalog. Cite a consumer-app rule like any other rule; the testers rate them.The prose of each shipped rule is in \`${contractPath}\`.`,
    "",
    ...catalog.map((r) => `- ${r.id}${r.consumerApp ? " (consumer-app rule)" : ""}: ${r.title}`),
    "",
    "## Tester reports",
    "",
    ...personas.map((p) => `- ${p.id} (${p.device}, viewport ${p.viewport.width}x${p.viewport.height}): \`${p.reportPath}\``),
    "",
    "## Verdicts",
    "",
    "- Give each finding one state: confirmed, plausible or rejected. A confirmed finding says how: `screenshot` (you read the viewport screenshot) or `recheck` (you repeated it in the running app).",
    "- Set disputed to true when testers disagree, or when the evidence does not settle the claim.",
    `- Re-check each disputed blocker or major finding in the running app and write it into \`recheck\`. Drive with \`openUsabilityTester\`, the export of \`${driverPath}\`. For the re-check, pass the viewport of a tester that reported the finding as \`viewport\`.`,
    "- Every other disputed finding stays plausible.",
    "- List in `testers` the personas that reported the finding.",
    ...(stubs.length
      ? [`- Reject a finding that only a declared stub service causes (\`environmentOnly\` in the report). Declared stubs: ${stubs.join("; ")}.`]
      : []),
    "",
    "## Clusters and routes",
    "",
    "- Put every confirmed or plausible finding into exactly one cluster. Put no rejected finding into a cluster. The route ranks the clusters by severity and tester count.",
    "- Search the open issues of the repository before you route a cluster.",
    '- `{"kind":"existing-issue","issue":<n>}`: an open issue covers the cluster.',
    '- `{"kind":"extend-issue","issue":<n>,"extension":"..."}`: an open issue covers part of it.',
    '- `{"kind":"new-issue","title":"...","draft":"...","nonGoals":["..."]}`: a new issue draft. File nothing.',
    '- `{"kind":"redesign-spike","reason":"..."}`: the structure is wrong and a patch does not fix it. The cluster holds a confirmed finding.',
    '- `{"kind":"deferred","reason":"..."}`.',
    "",
    "## Baseline",
    "",
    "State for each task whether the candidate build is better, equal or worse than the baseline.",
    "",
    "## Output",
    "",
    "Return one JSON object in this shape and no other text. Do not write it to a file.",
    "",
    "```json",
    JSON.stringify(exampleOutput(personas[0].id, tasks.length), null, 2),
    "```",
    "",
  ].join("\n");
}

const text = z.string().trim().min(1);
const issueNumber = z.number().int().positive();

function findingSchema(personaIds: string[], ruleIds: string[]) {
  return z.strictObject({
    id: text,
    description: text,
    severity: z.enum(SEVERITIES),
    testers: z.array(z.enum(personaIds)).min(1),
    rule: z.enum(ruleIds).optional(),
    heuristic: text.optional(),
    state: z.enum(["confirmed", "plausible", "rejected"]),
    confirmedBy: z.enum(["screenshot", "recheck"]).optional(),
    screenshot: text.optional(),
    disputed: z.boolean(),
    recheck: text.optional(),
    reason: text,
  }).superRefine((f, ctx) => {
    const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (f.rule === undefined && f.heuristic === undefined) fail("rule", "name a rule or a heuristic");
    if ((f.state === "confirmed") !== (f.confirmedBy !== undefined)) fail("confirmedBy", "a confirmed finding, and no other, says how it was confirmed");
    if (f.confirmedBy === "screenshot" && f.screenshot === undefined) fail("screenshot", "name the screenshot that confirms the finding");
    if (f.confirmedBy === "recheck" && f.recheck === undefined) fail("recheck", "describe the re-check");
    if (!f.disputed) return;
    if (f.severity === "minor") {
      if (f.state !== "plausible") fail("state", "a disputed minor finding stays plausible");
    } else if (f.recheck === undefined) fail("recheck", "re-check a disputed blocker or major finding in the running app");
    else if (f.confirmedBy === "screenshot") fail("confirmedBy", "a disputed finding is confirmed by re-check");
  });
}

const route = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing-issue"), issue: issueNumber }),
  z.strictObject({ kind: z.literal("extend-issue"), issue: issueNumber, extension: text }),
  z.strictObject({ kind: z.literal("new-issue"), title: text, draft: text, nonGoals: z.array(text).min(1) }),
  z.strictObject({ kind: z.literal("redesign-spike"), reason: text }),
  z.strictObject({ kind: z.literal("deferred"), reason: text }),
]);

function judgeSchema({ taskCount, personaIds, ruleIds }: { taskCount: number; personaIds: string[]; ruleIds: string[] }) {
  return z.strictObject({
    findings: z.array(findingSchema(personaIds, ruleIds)),
    clusters: z.array(z.strictObject({ id: text, title: text, findings: z.array(text).min(1), route })),
    tasks: z.array(z.strictObject({ task: z.number().int(), comparison: z.enum(["better", "equal", "worse"]), reason: text }))
      .length(taskCount)
      .refine((list) => list.every((t, i) => t.task === i + 1), { message: "tasks must be numbered 1 to n in goal order" }),
  }).superRefine((output, ctx) => {
    const fail = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message });
    const byId = new Map(output.findings.map((f) => [f.id, f]));
    if (byId.size !== output.findings.length) fail(["findings"], "finding ids must be unique");
    if (new Set(output.clusters.map((c) => c.id)).size !== output.clusters.length) fail(["clusters"], "cluster ids must be unique");
    const clustered = output.clusters.flatMap((c) => c.findings);
    for (const id of new Set(clustered)) {
      if (!byId.has(id)) fail(["clusters"], `unknown finding ${id}`);
      // `has` is the check above.
      else if (byId.get(id)!.state === "rejected") fail(["clusters"], `rejected finding ${id} belongs to no cluster`);
    }
    for (const f of output.findings) {
      const count = clustered.filter((id) => id === f.id).length;
      if (f.state !== "rejected" && count !== 1) fail(["clusters"], `finding ${f.id} must be in exactly one cluster, found ${count}`);
    }
    for (const c of output.clusters) {
      if (c.route.kind === "redesign-spike" && !c.findings.some((id) => byId.get(id)?.state === "confirmed")) {
        fail(["clusters"], `cluster ${c.id} needs a confirmed finding to route to a redesign spike`);
      }
    }
  });
}

type Judged = z.infer<ReturnType<typeof judgeSchema>>;

/** Clusters ranked by worst severity, then tester count, then id. */
function rankClusters(clusters: Judged["clusters"], findings: Judged["findings"]) {
  const byId = new Map(findings.map((f) => [f.id, f]));
  return clusters
    .map((c) => {
      // The schema refuses a cluster with an unknown finding id.
      const members = c.findings.map((id) => byId.get(id)!);
      const severity = SEVERITIES[Math.min(...members.map((f) => SEVERITIES.indexOf(f.severity)))];
      return { ...c, severity, testerCount: new Set(members.flatMap((f) => f.testers)).size };
    })
    .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity)
      || b.testerCount - a.testerCount
      || (a.id < b.id ? -1 : 1))
    .map((c, i) => ({ rank: i + 1, ...c }));
}

/** The parsed judge output with ranked clusters, or a throw that names every failing field. */
export function parseJudgeOutput(output: unknown, { taskCount, personaIds, catalog }: { taskCount: number; personaIds: string[]; catalog: Catalog }) {
  const parsed = parseOrThrow(
    judgeSchema({ taskCount, personaIds, ruleIds: judgeCitationIds(catalog) }),
    output,
    "the judge output",
    "have the judge return the output again with these fields fixed, then run write again",
  );
  return { ...parsed, clusters: rankClusters(parsed.clusters, parsed.findings) };
}

/** Tokens and wall time of every tester and the judge. `tokens` is null when the harness reports none. */
export function parseRunCosts(costs: unknown, personaIds: string[]) {
  const unit = z.strictObject({ tokens: z.number().int().nonnegative().nullable(), seconds: z.number().nonnegative() });
  const schema = z.strictObject(Object.fromEntries([...personaIds, "judge"].map((id) => [id, unit])));
  return parseOrThrow(schema, costs, "the costs file", "give one {tokens, seconds} entry per persona and one for judge, then run write again");
}

const oneLine = (value: string) => value.replace(/\s+/gu, " ").trim();

/** Question and findings of the redesign spike, or null when no cluster routes to one. */
export function buildRedesignSpike({ flow, tasks }: { flow: string; tasks: string[] }, judged: Pick<Judged, "clusters" | "findings">) {
  const clusters = judged.clusters.filter((c) => c.route.kind === "redesign-spike");
  if (!clusters.length) return null;
  const byId = new Map(judged.findings.map((f) => [f.id, f]));
  // The schema checked each id, the rule or heuristic, and the proof that `confirmedBy` names.
  const findings = clusters.flatMap((c) => c.findings.map((id) => byId.get(id)!))
    .filter((f) => f.state === "confirmed")
    .map((f) => `- ${f.severity}: ${oneLine(f.description)} (${oneLine((f.rule ?? f.heuristic)!)}; testers: ${f.testers.join(", ")}; confirmed by ${f.confirmedBy}: ${oneLine((f.confirmedBy === "recheck" ? f.recheck : f.screenshot)!)})`);
  return {
    question: `How should the flow "${oneLine(flow)}" be redesigned so that a new user reaches these goals: ${tasks.map(oneLine).join("; ")}?`,
    findings: findings.join("\n"),
  };
}
