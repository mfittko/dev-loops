#!/usr/bin/env node
/**
 * Gate-coordinator context emitter (ADR 2482, slice S5). The context holds the round (repo, PR, gate, head) and the
 * operator focus file as a pinned required read when one exists. The round procedure is the role template
 * `agents/templates/gate-coordinator.md`, pinned in the context and pulled as its first required read.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict, resolveRoleDispatch, resolveRoleModel } from "@dev-loops/core/config";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePrNumber } from "../_cli-primitives.mjs";
import { repoSlugFor } from "../github/_gate-artifact-paths.mjs";
import { assertContextReads, pinRoleTemplate } from "../github/_role-template.mjs";
import { WorkOrderRefusal, assertDispatchAdapter, buildDispatchPayload, gateChildAgentTypes, materializationHash, publishExecution, registerWorkOrderRole, renderTemplatePullRead, workOrderDigest } from "../github/_work-order-protocol.mjs";
import { viewPr } from "../github/view-pr.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { checkBaseFreshness } from "./pre-write-remote-freshness-guard.mjs";

const ROLE = "gate-coordinator";
const GATES = ["draft_gate", "pre_approval_gate", "review"];
const USAGE = `Usage: emit-gate-coordinator-work-order.mjs --repo <owner/name> --pr <n> --gate <${GATES.join("|")}> --head-sha <sha> --harness <claude|pi|codex> [--operator-focus-file <path>] [--angles <json>]

Emit the gate-coordinator context of one gate round and its exact dispatch payload. Run it from the review-target checkout.
The context holds repo, PR, gate and head; the operator focus file is a pinned required read. Dispatch dispatchPayload unchanged.
--angles takes a JSON array of review-angle names, only with --gate review: the verify-prior-pre-approval-acts round stores the plan's angles in the context.
A pre_approval_gate round at a head that does not contain origin/<PR base> refuses with base_stale_integrate_first.
Exit 0 publishes the pointer; exit 1 prints a refusal and its recovery.

${JQ_OUTPUT_USAGE}`;
const RECOVERY = "rerun the emitter from the review-target checkout with the round's repo, PR, gate and head, then dispatch its new pointer";
const refuse = (reason, error) => new WorkOrderRefusal(reason, error, false, RECOVERY);
function parseAngles(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw refuse("angles_invalid", "--angles must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((angle) => typeof angle !== "string" || angle.trim() === "")) {
    throw refuse("angles_invalid", "--angles must be a non-empty JSON array of non-empty angle names");
  }
  return [...new Set(parsed.map((angle) => angle.trim()))];
}
const REF_RE =/^gate-coordinator:([^/\s#]+\/[^/\s#]+)#(\d+):(draft_gate|pre_approval_gate|review):([0-9a-f]{40})$/;
const unitDir = (tmpRoot, repo, pr, gate, head) => path.join(tmpRoot, "gate-coordinator-work-orders", repoSlugFor(repo), `pr-${pr}`, `${gate}-${head}`);
const render = (order, execution) => `# Gate-coordinator execution context

${renderTemplatePullRead(order.roleTemplate, execution)}\`\`\`json
${JSON.stringify(order, null, 2)}
\`\`\`
`;

// The latest emission of one round wins: an older execution of it cannot pull.
async function locate({ ref, execution, tmpRoots, pull = false }) {
  const match = REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, gate, head] = match;
  for (const tmpRoot of tmpRoots) {
    const dir = unitDir(tmpRoot, repo, pr, gate, head);
    const plan = await readFile(path.join(dir, "current.json"), "utf8").then(JSON.parse).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw refuse("local_materialization_integrity_failure", `gate-coordinator plan under ${dir} is unreadable: ${error.message}`);
    });
    if (!plan || plan.workOrderRef !== ref) continue;
    if (plan.executionIdentity !== execution) return null;
    // A pinned read is checked at the pull only; acceptance keeps its receipt and supersession checks.
    for (const read of pull ? plan.workOrder.requiredReads : []) {
      const bytes = await readFile(read.path).catch(() => null);
      if (bytes === null || materializationHash(bytes) !== `sha256:${read.sha256}` || bytes.length !== read.bytes) {
        throw refuse("local_materialization_integrity_failure", `gate-coordinator ${read.kind} ${read.path} no longer matches its pinned bytes`);
      }
    }
    return {
      ...plan, materializationPath: path.join(dir, `context-${execution}.md`),
      materializationHash: materializationHash(render(plan.workOrder, execution)), subject: plan.workOrder.target,
    };
  }
  return null;
}

registerWorkOrderRole(ROLE, {
  locate,
  validate: (order) => order.operation === "round" && order.roleTemplate?.role === ROLE ? null : "gate-coordinator context must authorize a round and pin its role template",
});

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), env = process.env, run, stdout = process.stdout, stderr = process.stderr } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "head-sha": { type: "string" }, harness: { type: "string" },
      "operator-focus-file": { type: "string" }, angles: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
    } }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const outputError = preflightFieldsSpec(values.fields, { jq: values.jq, silent: values.silent, stderr }) ?? preflightJqFilter(values.jq, { stderr });
    if (outputError !== undefined) return outputError;
    const { owner, name } = parseRepoSlug(values.repo);
    const repo = `${owner}/${name}`;
    const pr = parsePrNumber(values.pr);
    const head = values["head-sha"]?.toLowerCase();
    if (!GATES.includes(values.gate) || !/^[0-9a-f]{40}$/.test(head ?? "")) throw refuse("invalid_gate_round", `--gate must be one of ${GATES.join(", ")} and --head-sha 40 hex characters`);
    assertDispatchAdapter(ROLE, values.harness);
    let angles;
    if (values.angles !== undefined) {
      if (values.gate !== "review") throw refuse("angles_invalid", "--angles is accepted only with --gate review");
      angles = parseAngles(values.angles);
    }
    const checkout = await realpath(resolveRepoRoot(cwd));
    // Before the first write. Only pre_approval_gate needs the base in its head (ADR 0326).
    if (values.gate === "pre_approval_gate") {
      const { pr: { baseRefName } } = await viewPr({ repo, pr, fields: "baseRefName" }, { env, run });
      if (!baseRefName) throw refuse("base_unresolved", `PR #${pr} in ${repo} reports no baseRefName`);
      const freshness = await checkBaseFreshness({ base: baseRefName, head, cwd: checkout, env, trusted: true });
      if (freshness.error === "base_stale_integrate_first") {
        const more = freshness.newerCommits.length > 5 ? ` (+${freshness.newerCommits.length - 5} more)` : "";
        throw new WorkOrderRefusal(freshness.error, `head ${head} does not contain origin/${baseRefName} (GATE-EXEC-BASE-REFRESH); newer commits: ${freshness.newerCommits.slice(0, 5).join("; ")}${more}`, false, freshness.recovery);
      }
    }
    const tmpRoot = path.join(checkout, "tmp");
    const requiredReads = [];
    if (values["operator-focus-file"] !== undefined) {
      const file = await realpath(path.resolve(cwd, values["operator-focus-file"])).catch(() => null);
      const bytes = file === null ? null : await readFile(file).catch(() => null);
      if (bytes === null) throw refuse("operator_focus_unreadable", `operator focus file ${values["operator-focus-file"]} is not a readable file`);
      requiredReads.push({ kind: "operator-focus", path: file, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, before: "round" });
    }
    assertContextReads(ROLE, { requiredReads }, checkout);
    const configResult = await loadDevLoopConfigStrict({ repoRoot: checkout });
    // The template keys its gate-specific steps by `gate:<gate>`: the round pulls only its own gate's steps.
    const roleTemplate = await pinRoleTemplate({ role: ROLE, tmpRoot, config: configResult.config, keys: [`gate:${values.gate}`] });
    // The round's literal directories and agent types: the Bash gate resolves a redirect target only from a literal path.
    const slug = repoSlugFor(repo);
    const round = {
      paths: { context: path.join(tmpRoot, "gate-context", slug, `pr-${pr}`), fanin: path.join(tmpRoot, "gate-fanin", slug, `pr-${pr}`, `${values.gate}-${head}`), judge: path.join(tmpRoot, "gate-judge", slug, `pr-${pr}`, `${values.gate}-${head}`) },
      agentTypes: gateChildAgentTypes(checkout),
    };
    const workOrder = { role: ROLE, operation: "round", target: { repo, pr, checkout }, gate: values.gate, headSha: head, ...(angles && { angles }), round, roleTemplate, requiredReads };
    const workOrderRef = `${ROLE}:${repo}#${pr}:${values.gate}:${head}`;
    const executionIdentity = `g${Date.now()}-${randomBytes(4).toString("hex")}`;
    const identity = { workOrderRef, workOrderDigest: workOrderDigest(workOrder), executionIdentity };
    const harness = values.harness;
    const model = harness === "codex" ? null : resolveRoleModel(configResult.config, { role: ROLE, harness });
    const nativeOverrides = harness === "codex" ? resolveRoleDispatch(configResult, { role: ROLE, harness }).nativeOverrides : {};
    const dir = unitDir(tmpRoot, repo, pr, values.gate, head);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `context-${executionIdentity}.md`), render(workOrder, executionIdentity));
    const dispatchPrompt = await publishExecution({ tmpRoot, identity });
    const dispatchPayload = { ...buildDispatchPayload({ role: ROLE, harness, prompt: dispatchPrompt, cwd: checkout, executionIdentity, model }), ...nativeOverrides };
    // The record follows a successful publish, so a failed emission supersedes nothing (the output selectors were preflighted).
    const pending = path.join(dir, `current-${executionIdentity}.json`);
    await writeFile(pending, `${JSON.stringify({ ...identity, workOrder })}\n`);
    await rename(pending, path.join(dir, "current.json"));
    return emitResult({ ok: true, ...identity, dispatchPrompt, dispatchPayload }, { fields: values.fields, jq: values.jq, silent: values.silent, stdout, stderr });
  } catch (error) {
    if (!values?.silent) stdout.write(`${JSON.stringify({ ok: false, refusal: error.refusal ?? "gate_coordinator_emission_failed", error: error.message, recovery: error.recovery ?? RECOVERY })}\n`);
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
