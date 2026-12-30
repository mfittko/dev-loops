#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRoleDispatch, resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { GATE_FULL_LABEL } from "@dev-loops/core/loop/gate-dispatch-policy";
import { isTrustedGraphqlComment } from "@dev-loops/core/github/comment-trust";
import { CommentTrustConfigError, loadCommentTrustConfig, writeCommentTrustRefusal } from "../github/_comment-trust-config.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { IDENTITY_ROLES } from "@dev-loops/core/loop/work-order-digest";
import { resolveSpecFromBody } from "@dev-loops/core/loop/spec-authority";
import { classifyValidationCommand, readValidationPaths } from "@dev-loops/core/loop/validation-classify";
import { OperatorFocusRefusal, instructionDigestEntry, normalizeWorkerInstruction } from "./_operator-focus.mts";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber, parsePrNumber } from "../_cli-primitives.mts";
import { assertContextReads, harnessKeys, pinRoleTemplate } from "../github/_role-template.mts";
import { EMITTED_WORKER_ROLES, assertDispatchAdapter, buildDispatchPayload, buildDispatchPointer, materializationHash, registerWorkOrderRole, renderTemplatePullRead, verifyExecutionReceipts, workOrderDigest, WorkOrderRefusal, writeExecutionIndex } from "../github/_work-order-protocol.mts";
import { viewIssue } from "../github/view-issue.mts";
import { viewPr } from "../github/view-pr.mts";
import { emitResult, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";
import "./emit-coordinator-work-order.mts";
import { buildImplementationBrief } from "./implementation-brief.mts";
import { readImplementationAngleDiff, resolveImplementationAngles } from "./_self-check-items.mts";
import { forecastPaths } from "@dev-loops/core/loop/size-forecast";
import { lintSpec } from "./spec-lint.mts";

const pickLint = ({ findings, advisories }) => ({ findings, advisories });

const USAGE = `Usage: emit-worker-work-order.mjs --role <${EMITTED_WORKER_ROLES.join("|")}> --harness <claude|pi|codex> --repo <owner/name>
  (--issue <n> | --pr <n> | --lightweight-context <coordinator execution> | --plan-file <path>) [--paths <p,...>] [--instruction-file <path>]

Emit a worker context and its exact dispatch payload from the referenced spec.
--instruction-file (developer and quality only) names a JSON file { correction?: string, commands?: string[] }. The order stores it as \`instruction\`. A command must equal a non-templated command of validation.paths and must not run full-repository validation.
Run from the authorized branch checkout. Implementation requires a formal PR-body spec for --pr.
Before PR creation, --lightweight-context reads the draft body from the pulled issue-less coordinator.
--paths is implementation-only. The refiner reads planned paths from the spec's Size forecast section.
Exit 0 publishes the pointer; exit 1 prints a refusal and its recovery.
Invalid output selectors exit 2 without superseding a worker context.

${JQ_OUTPUT_USAGE}`;
const RECOVERY = "rerun the emitter with the target branch checkout and exactly one canonical spec reference; dispatch its new pointer";
const refuse = (reason, error) => new WorkOrderRefusal(reason, error, false, RECOVERY);
const unitPath = (tmpRoot, ref) => path.join(tmpRoot, "worker-work-orders", ref.replace(":", "-"));
const readNames = { spec: "spec.md", comments: "comments.json" };
const operationFor = (role) => role === "refiner" ? "refine" : "implement";
const render = (order, execution) => `# Worker execution context

${renderTemplatePullRead(order.roleTemplate, execution)}\`\`\`json
${JSON.stringify(order, null, 2)}
\`\`\`
`;

async function locateWorker({ ref, execution, cwd, pull }) {
  const [role, key, extra] = ref.split(":");
  if (!EMITTED_WORKER_ROLES.includes(role) || !/^[0-9a-f]{64}$/.test(key) || extra !== undefined) return null;
  const dir = unitPath(resolveGateArtifactTmpRoot(cwd), ref);
  // The latest atomically published plan wins. Older executions of this unit cannot pull or hand back.
  const plan = await readFile(path.join(dir, "current.json"), "utf8").then(JSON.parse).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw refuse("local_materialization_integrity_failure", `worker plan under ${dir} is unreadable: ${error.message}`);
  });
  if (!plan || plan.executionIdentity !== execution) return null;
  const { workOrder } = plan;
  const executionDir = path.join(dir, execution);
  if (!workOrder?.requiredReads?.length) throw refuse("local_materialization_integrity_failure", `worker plan under ${dir} is missing its pinned spec`);
  if (pull) {
    const kinds = role === "refiner" && Number.isInteger(workOrder.specRef) ? ["spec", "comments"] : ["spec"];
    if (workOrder.requiredReads.map(({ kind }) => kind).join(",") !== kinds.join(",")) {
      throw refuse("local_materialization_integrity_failure", `worker context under ${executionDir} is missing its pinned inputs`);
    }
    for (const { kind, path: file, bytes, sha256 } of workOrder.requiredReads) {
      let content;
      try {
        const canonical = path.join(await realpath(executionDir), readNames[kind]);
        if (file !== canonical || await realpath(file) !== canonical) throw new Error(`${kind} path does not match the execution`);
        content = await readFile(canonical);
      } catch (error) {
        throw refuse("local_materialization_integrity_failure", `worker ${kind} under ${executionDir} is unreadable: ${error.message}`);
      }
      if (materializationHash(content) !== `sha256:${sha256}` || content.length !== bytes || (kind === "spec" && workOrder.specDigest !== `sha256:${sha256}`)) {
        throw refuse("local_materialization_integrity_failure", `worker ${kind} ${file} no longer matches the emitted bytes`);
      }
    }
  }
  return {
    ...plan, materializationPath: path.join(executionDir, "context.md"),
    materializationHash: materializationHash(render(workOrder, execution)), subject: workOrder.target,
  };
}

for (const role of EMITTED_WORKER_ROLES) {
  registerWorkOrderRole(role, {
    locate: locateWorker,
    validate: (order) => order.operation === operationFor(role) && order.roleTemplate?.role === role
      ? null : `worker context must authorize ${operationFor(role)} and pin its role template`,
  });
}

const INSTRUCTION_RECOVERY = "write a JSON file { correction?: string, commands?: string[] } whose commands are non-templated validation.paths commands of .devloops and none runs full-repository validation, then emit again with --instruction-file <path>";

/** Read and normalize the coordinator-authored worker instruction (developer and quality only); null when absent or empty. */
async function readInstruction(file, role, checkout) {
  if (file === undefined) return null;
  const fail = (error, recovery = INSTRUCTION_RECOVERY) => new WorkOrderRefusal("invalid_worker_instruction", error, false, recovery);
  if (role !== "developer" && role !== "quality") throw fail("--instruction-file applies only to the developer and quality roles", "omit --instruction-file, or emit a developer or quality order");
  const bytes = await readFile(path.resolve(checkout, file), "utf8").catch(() => { throw fail(`worker instruction file is missing or unreadable: ${file}`); });
  let raw;
  try { raw = JSON.parse(bytes); } catch { throw fail(`worker instruction file is not JSON: ${file}`); }
  const allowedCommands = readValidationPaths(checkout).flatMap(({ commands }) => commands).filter((command) => !command.includes("{path}"));
  try {
    return normalizeWorkerInstruction(raw, { allowedCommands, classify: classifyValidationCommand });
  } catch (error) {
    if (error instanceof OperatorFocusRefusal) throw fail(error.message);
    throw error;
  }
}

async function resolveSpec(values, repo, checkout) {
  const refining = values.role === "refiner";
  const snapshot = (found) => {
    if (refining && !Array.isArray(found.comments)) throw refuse("invalid_spec", "refinement target returned no comments snapshot");
    if (refining && typeof found.title !== "string") throw refuse("invalid_spec", "refinement target returned no title");
    const spec = Buffer.from(found.body);
    if (!refining) return { spec };
    loadCommentTrustConfig({ repoRoot: checkout });
    const comments = found.comments.map((comment) => isTrustedGraphqlComment(comment) ? comment : {
      skippedUntrusted: true, login: comment?.author?.login, authorAssociation: comment?.authorAssociation,
    });
    return { spec, specTitle: found.title, comments: Buffer.from(`${JSON.stringify(comments, null, 2)}\n`) };
  };
  if (values.issue !== undefined) {
    const issue = parseIssueNumber(values.issue);
    const { issue: found } = await viewIssue({ repo, issue, fields: refining ? "number,title,body,comments" : "number,body" });
    if (found.number !== issue || typeof found.body !== "string") throw refuse("invalid_spec", `issue ${issue} returned no matching body`);
    return { specSource: "issue", specRef: issue, ...snapshot(found) };
  }
  const execution = values["lightweight-context"];
  if (execution !== undefined) {
    const context = await verifyExecutionReceipts({
      role: "coordinator", execution, cwd: checkout, receiptTmpRoot: resolveGateArtifactTmpRoot(checkout),
      tmpRoots: resolveLedgerCheckouts(checkout).map((root) => path.join(root, "tmp")),
    });
    if (!context.ok || context.target?.repo !== repo || !context.lightweightText) {
      throw refuse("invalid_spec", "expected a pulled issue-less lightweight coordinator for this repository");
    }
    return { specSource: "pr_body", specRef: execution, spec: Buffer.from(context.lightweightText) };
  }
  if (values.pr !== undefined) {
    const pr = parsePrNumber(values.pr);
    const { pr: found } = await viewPr({ repo, pr, fields: `number,body,baseRefName,headRefOid,labels${refining ? ",title,comments" : ""}` });
    if (found.number !== pr || typeof found.body !== "string" || (!refining && resolveSpecFromBody(found.body, { prDescription: true }).specSource !== "pr_body")) {
      throw refuse("invalid_spec", `PR ${pr} returned no formal PR-body spec`);
    }
    return { specSource: "pr_body", specRef: pr, ...snapshot(found), prState: found };
  }
  const plan = await realpath(path.resolve(checkout, values["plan-file"]));
  if (!plan.startsWith(await realpath(checkout) + path.sep) || !(await stat(plan)).isFile()) {
    throw refuse("invalid_spec", "the plan must be a regular file inside the authorized checkout");
  }
  return { specSource: "plan_file", specRef: plan, spec: await readFile(plan) };
}

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      role: { type: "string" }, harness: { type: "string" }, repo: { type: "string" },
      issue: { type: "string" }, pr: { type: "string" }, "lightweight-context": { type: "string" }, "plan-file": { type: "string" }, paths: { type: "string" }, "instruction-file": { type: "string" },
      help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
    } }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const outputError = preflightFieldsSpec(values.fields, { jq: values.jq, silent: values.silent, stderr })
      ?? preflightJqFilter(values.jq, { stderr });
    if (outputError !== undefined) return outputError;
    const { role, harness } = values;
    if (!EMITTED_WORKER_ROLES.includes(role) || [values.issue, values.pr, values["lightweight-context"], values["plan-file"]].filter((v) => v !== undefined).length !== 1) {
      throw refuse("invalid_worker_request", "choose a worker role and one of --issue, --pr, --lightweight-context or --plan-file");
    }
    const refining = role === "refiner";
    if (refining && values.paths !== undefined) throw refuse("invalid_worker_request", "the refiner takes paths from the referenced spec's Size forecast; omit --paths");
    assertDispatchAdapter(role, harness);
    const { owner, name } = parseRepoSlug(values.repo);
    const repo = `${owner}/${name}`;
    const checkout = resolveRepoRoot(cwd);
    const instruction = await readInstruction(values["instruction-file"], role, checkout);
    const git = (...args) => execFileSync("git", args, { cwd: checkout, env: gitEnvNoDirOverrides(), encoding: "utf8", timeout: 10_000 }).trim();
    const branch = git("branch", "--show-current");
    if (!branch) throw refuse("invalid_worker_checkout", "the authorized checkout needs a named branch");
    const target = { repo, checkout, branch, headSha: git("rev-parse", "HEAD") };
    const { specSource, specRef, specTitle, spec, comments, prState } = await resolveSpec(values, repo, checkout);
    if (prState && prState.headRefOid !== target.headSha) {
      const error = prState.headRefOid
        ? `checkout HEAD ${target.headSha} differs from the current PR head ${prState.headRefOid}`
        : `PR ${repo}#${specRef} returned no headRefOid`;
      throw new WorkOrderRefusal("invalid_worker_checkout", error, false, "refresh the PR head, use its authorized checkout, then emit the work order again");
    }
    const paths = values.paths === undefined ? [] : values.paths.split(",");
    const body = spec.toString("utf8");
    const projection = refining
      ? { specTitle, ...pickLint(await lintSpec({ body, repoRoot: checkout, issue: specSource === "issue" ? specRef : undefined })) }
      : { brief: await buildImplementationBrief({ body, repoRoot: checkout, paths }) };
    const tmpRoot = resolveGateArtifactTmpRoot(checkout);
    // The executing toolchain is the worktree, including when main still has the previous puller.
    const executionTmpRoot = path.join(checkout, "tmp");
    const unit = materializationHash(JSON.stringify([repo, branch, specSource, specRef])).slice(7);
    const workOrderRef = `${role}:${unit}`;
    const prefix = Object.keys(IDENTITY_ROLES).find((key) => IDENTITY_ROLES[key] === role);
    const executionIdentity = `${prefix}${Date.now()}-${randomBytes(4).toString("hex")}`;
    const dir = unitPath(tmpRoot, workOrderRef);
    const executionDir = path.join(dir, executionIdentity);
    const specDigest = materializationHash(spec);
    const inputs = comments ? { spec, comments } : { spec };
    const requiredReads = Object.entries(inputs).map(([kind, content]) => ({
      kind, path: path.join(executionDir, readNames[kind]), sha256: materializationHash(content).slice(7),
      bytes: content.length, before: refining ? "synthesis" : "edit",
    }));
    assertContextReads(role, { requiredReads }, checkout);
    const configResult = await loadDevLoopConfigStrict({ repoRoot: checkout });
    const { config } = configResult;
    const angleDiff = refining ? {} : await readImplementationAngleDiff(config, { repoRoot: checkout, head: target.headSha, baseRefName: prState?.baseRefName });
    const angleSelection = await resolveImplementationAngles(config, {
      ...angleDiff,
      plannedPaths: refining ? forecastPaths(body) : projection.brief.touchedPaths,
      fullLabel: prState?.labels?.some((label) => (label?.name ?? label) === GATE_FULL_LABEL),
      seamInput: { repo, pr: prState?.number, headSha: target.headSha, tmpRoot: executionTmpRoot },
    }, checkout);
    const roleTemplate = await pinRoleTemplate({ role, tmpRoot: executionTmpRoot, keys: harnessKeys(harness), config, angleSelection });
    const workOrder = { role, operation: operationFor(role), target, specSource, specRef, specDigest, ...projection, ...(instruction ? { instruction, ...instructionDigestEntry(instruction) } : {}), angleSelection, roleTemplate, requiredReads };
    const identity = { workOrderRef, workOrderDigest: workOrderDigest(workOrder), executionIdentity };
    const model = harness === "codex" ? null : resolveRoleModel(config, { role, harness });
    const nativeOverrides = harness === "codex" ? resolveRoleDispatch(configResult, { role, harness }).nativeOverrides : {};
    const dispatchPrompt = buildDispatchPointer({ ...identity, tmpRoot: executionTmpRoot });
    const dispatchPayload = { ...buildDispatchPayload({ role, harness, prompt: dispatchPrompt, cwd: checkout, executionIdentity, model }), ...nativeOverrides };
    // Validate the output result before superseding the current worker. Emit only after persistence succeeds.
    let output = "";
    const status = emitResult({ ok: true, ...identity, dispatchPrompt, dispatchPayload }, {
      fields: values.fields, jq: values.jq, silent: values.silent, stdout: { write: (text) => { output += text; } }, stderr,
    });
    if (status !== 0) return status;
    await mkdir(dir, { recursive: true });
    await mkdir(executionDir);
    for (const read of requiredReads) await writeFile(read.path, inputs[read.kind]);
    await writeFile(path.join(executionDir, "context.md"), render(workOrder, executionIdentity));
    await writeExecutionIndex(executionTmpRoot, identity);
    const pending = path.join(executionDir, "current.json");
    await writeFile(pending, `${JSON.stringify({ ...identity, workOrder })}\n`);
    await rename(pending, path.join(dir, "current.json"));
    if (output) stdout.write(output);
    return 0;
  } catch (error) {
    if (error instanceof CommentTrustConfigError) return writeCommentTrustRefusal(error, stderr);
    if (!values?.silent) stdout.write(`${JSON.stringify({ ok: false, refusal: error.refusal ?? "worker_emission_failed", error: error.message, recovery: error.recovery ?? RECOVERY })}\n`);
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
