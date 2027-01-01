#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDevLoopConfigStrict, readValidationPaths } from "@dev-loops/core/config";
import { resolveRoleDispatch, resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { GATE_FULL_LABEL } from "@dev-loops/core/loop/gate-dispatch-policy";
import { isTrustedGraphqlComment } from "@dev-loops/core/github/comment-trust";
import { CommentTrustConfigError, TRUST_REFUSAL, loadCommentTrustConfig } from "../github/_comment-trust-config.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { IDENTITY_ROLES } from "@dev-loops/core/loop/work-order-digest";
import { resolveSpecFromBody } from "@dev-loops/core/loop/spec-authority";
import { classifyValidationCommand } from "@dev-loops/core/loop/validation-classify";
import { OperatorFocusRefusal, instructionDigestEntry, normalizeWorkerInstruction } from "./_operator-focus.mts";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseIssueNumber, parsePrNumber } from "../_cli-primitives.mts";
import { assertContextReads, harnessKeys, pinRoleTemplate } from "../github/_role-template.mts";
import { EMITTED_WORKER_ROLES, assertDispatchAdapter, buildDispatchPayload, buildDispatchPointer, materializationHash, verifyExecutionReceipts, workOrderDigest, WorkOrderRefusal, writeExecutionIndex } from "../github/_work-order-protocol.mts";
import "../github/_coordinator-work-order.mts"; // registers the coordinator role adapter that --lightweight-context reads
import { RECOVERY, operationFor, readNames, refuse, render, unitPath } from "../github/_worker-work-order.mts";
import { viewIssue } from "../github/view-issue.mts";
import { viewPr } from "../github/view-pr.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, outputStatus, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { buildImplementationBrief } from "./implementation-brief.mts";
import { readImplementationAngleDiff, resolveImplementationAngles } from "./_self-check-items.mts";
import { evaluatePrSizeBudget } from "./check-size-budget.mts";
import { forecastPaths } from "@dev-loops/core/loop/size-forecast";
import { lintSpec } from "./spec-lint.mts";

const pickLint = ({ findings, advisories }: { findings: unknown; advisories: unknown }) => ({ findings, advisories });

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

const INSTRUCTION_RECOVERY = "write a JSON file { correction?: string, commands?: string[] } whose commands are non-templated validation.paths commands of .devloops and none runs full-repository validation, then emit again with --instruction-file <path>";

/** Read and normalize the coordinator-authored worker instruction (developer and quality only); null when absent or empty. */
async function readInstruction(file: string | undefined, role: string, checkout: string) {
  if (file === undefined) return null;
  const fail = (error: string, recovery = INSTRUCTION_RECOVERY) => new WorkOrderRefusal("invalid_worker_instruction", error, false, recovery);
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

const parseValues = (argv: string[]) => parseArgs({ args: argv, options: {
  role: { type: "string" }, harness: { type: "string" }, repo: { type: "string" },
  issue: { type: "string" }, pr: { type: "string" }, "lightweight-context": { type: "string" }, "plan-file": { type: "string" }, paths: { type: "string" }, "instruction-file": { type: "string" },
  help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
} }).values;

type Values = ReturnType<typeof parseValues>;

interface Spec { specSource: string; specRef: number | string; spec: Buffer; specTitle?: string; comments?: Buffer; prState?: any }

async function resolveSpec(values: Values, repo: string, checkout: string): Promise<Spec> {
  const refining = values.role === "refiner";
  const snapshot = (found: any) => {
    if (refining && !Array.isArray(found.comments)) throw refuse("invalid_spec", "refinement target returned no comments snapshot");
    if (refining && typeof found.title !== "string") throw refuse("invalid_spec", "refinement target returned no title");
    const spec = Buffer.from(found.body);
    if (!refining) return { spec };
    loadCommentTrustConfig({ repoRoot: checkout });
    const comments = found.comments.map((comment: any) => isTrustedGraphqlComment(comment) ? comment : {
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
  // cast: the request check needs one spec source, and this is the last one.
  const plan = await realpath(path.resolve(checkout, values["plan-file"]!));
  if (!plan.startsWith(await realpath(checkout) + path.sep) || !(await stat(plan)).isFile()) {
    throw refuse("invalid_spec", "the plan must be a regular file inside the authorized checkout");
  }
  return { specSource: "plan_file", specRef: plan, spec: await readFile(plan) };
}

interface Options extends OutputOptions {
  values?: Values;
  error?: unknown;
}

type Result = { ok: boolean; [key: string]: unknown };

// A parser error returns as a value, so that the operation prints the one failure shape.
function parseCliArgs(argv: string[]): Options {
  try {
    const values = parseValues(argv);
    return { help: values.help, jq: values.jq, silent: values.silent, fields: values.fields, values };
  } catch (error) {
    return { error };
  }
}

async function emitOrder(options: Options, { cwd = process.cwd(), stderr }: CommandContext): Promise<Result> {
  try {
    if (options.error) throw options.error;
    // cast: without a parser error the parser gives the values.
    const values = options.values!;
    const { role, harness } = values;
    // cast (`role!`): no list holds a missing role.
    if (!EMITTED_WORKER_ROLES.includes(role!) || [values.issue, values.pr, values["lightweight-context"], values["plan-file"]].filter((v) => v !== undefined).length !== 1) {
      throw refuse("invalid_worker_request", "choose a worker role and one of --issue, --pr, --lightweight-context or --plan-file");
    }
    const refining = role === "refiner";
    if (refining && values.paths !== undefined) throw refuse("invalid_worker_request", "the refiner takes paths from the referenced spec's Size forecast; omit --paths");
    assertDispatchAdapter(role, harness);
    const { owner, name } = parseRepoSlug(values.repo);
    const repo = `${owner}/${name}`;
    const checkout = resolveRepoRoot(cwd);
    // cast (`role!`): the request check above refuses a missing role.
    const instruction = await readInstruction(values["instruction-file"], role!, checkout);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, env: gitEnvNoDirOverrides(), encoding: "utf8", timeout: 10_000 }).trim();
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
      // cast (`as never[]`): the untyped default of the brief builder infers that type.
      : { brief: await buildImplementationBrief({ body, repoRoot: checkout, paths: paths as never[] }) };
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
    const inputs: Record<string, Buffer> = comments ? { spec, comments } : { spec };
    const requiredReads = Object.entries(inputs).map(([kind, content]) => ({
      kind, path: path.join(executionDir, readNames[kind]), sha256: materializationHash(content).slice(7),
      bytes: content.length, before: refining ? "synthesis" : "edit",
    }));
    assertContextReads(role, { requiredReads }, checkout);
    const configResult = await loadDevLoopConfigStrict({ repoRoot: checkout });
    const { config } = configResult;
    const angleDiff = refining ? {} : await readImplementationAngleDiff(config, { repoRoot: checkout, head: target.headSha, baseRefName: prState?.baseRefName, evaluateSize: evaluatePrSizeBudget });
    const angleSelection = await resolveImplementationAngles(config, {
      ...angleDiff,
      // casts: an implementation projection holds the brief, and its touched paths are strings.
      plannedPaths: refining ? forecastPaths(body) : projection.brief!.touchedPaths as string[],
      fullLabel: prState?.labels?.some((label: any) => (label?.name ?? label) === GATE_FULL_LABEL),
      seamInput: { repo, pr: prState?.number, headSha: target.headSha, tmpRoot: executionTmpRoot },
    }, checkout);
    const roleTemplate = await pinRoleTemplate({ role, tmpRoot: executionTmpRoot, keys: harnessKeys(harness), config, angleSelection });
    // cast (`role!`): the request check above refuses a missing role.
    const workOrder = { role, operation: operationFor(role!), target, specSource, specRef, specDigest, ...projection, ...(instruction ? { instruction, ...instructionDigestEntry(instruction) } : {}), angleSelection, roleTemplate, requiredReads };
    const identity = { workOrderRef, workOrderDigest: workOrderDigest(workOrder), executionIdentity };
    const model = harness === "codex" ? null : resolveRoleModel(config, { role, harness });
    const nativeOverrides = harness === "codex" ? resolveRoleDispatch(configResult, { role, harness }).nativeOverrides : {};
    const dispatchPrompt = buildDispatchPointer({ ...identity, tmpRoot: executionTmpRoot });
    const dispatchPayload = { ...buildDispatchPayload({ role, harness, prompt: dispatchPrompt, cwd: checkout, executionIdentity, model }), ...nativeOverrides };
    // Validate the output result before superseding the current worker. The runner emits only after persistence succeeds.
    const result = { ok: true, ...identity, dispatchPrompt, dispatchPayload };
    if (outputStatus(result, options) !== 0) return result;
    await mkdir(dir, { recursive: true });
    await mkdir(executionDir);
    for (const read of requiredReads) await writeFile(read.path, inputs[read.kind]);
    await writeFile(path.join(executionDir, "context.md"), render(workOrder, executionIdentity));
    await writeExecutionIndex(executionTmpRoot, identity);
    const pending = path.join(executionDir, "current.json");
    await writeFile(pending, `${JSON.stringify({ ...identity, workOrder })}\n`);
    await rename(pending, path.join(dir, "current.json"));
    return result;
  } catch (error: any) {
    // The runner prints a trust refusal (TRUST_REFUSAL).
    if (error instanceof CommentTrustConfigError) throw error;
    stderr.write(`${formatCliError(error)}\n`);
    return { ok: false, refusal: error.refusal ?? "worker_emission_failed", error: error.message, recovery: error.recovery ?? RECOVERY };
  }
}

const SHELL: CommandShell<Options, Result> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: emitOrder,
  // Named rows, not a spread: a spread marks a command that loads the trust config on each run, and only a refiner run does.
  formatError: TRUST_REFUSAL.formatError,
  errorExit: TRUST_REFUSAL.errorExit,
  render: (result, options) => (result.ok ? undefined : options.silent ? "" : `${JSON.stringify(result)}\n`),
  strictPaths: false,
  exitCode: (result, _options, code) => (result.ok ? code : 1),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
