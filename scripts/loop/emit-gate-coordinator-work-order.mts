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
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRoleDispatch, resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parsePrNumber } from "../_cli-primitives.mts";
import { readFullLabel } from "../github/_gate-angles.mts";
import { repoSlugFor } from "../github/_gate-artifact-paths.mts";
import { GATE_NAMES } from "../github/_gate-names.mts";
import { ROLE, RECOVERY, refuse, render, unitDir } from "../github/_gate-coordinator-work-order.mts";
import { SECOND_MODEL_LABEL } from "../github/_second-model-review.mts";
import { assertContextReads, pinRoleTemplate } from "../github/_role-template.mts";
import { WorkOrderRefusal, assertDispatchAdapter, buildDispatchPayload, gateChildAgentTypes, publishExecution, workOrderDigest } from "../github/_work-order-protocol.mts";
import { viewPr } from "../github/view-pr.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { checkBaseFreshness } from "./pre-write-remote-freshness-guard.mts";

const USAGE = `Usage: emit-gate-coordinator-work-order.mjs --repo <owner/name> --pr <n> --gate <${GATE_NAMES.join("|")}> --head-sha <sha> --harness <claude|pi|codex> [--operator-focus-file <path>] [--angles <json>]

Emit the gate-coordinator context of one gate round and its exact dispatch payload. Run it from the review-target checkout.
The context holds repo, PR, gate and head; the operator focus file is a pinned required read. Dispatch dispatchPayload unchanged.
--angles takes a JSON array of review-angle names, only with --gate review: the verify-prior-pre-approval-acts round stores the plan's angles in the context.
A pre_approval_gate round at a head that does not contain origin/<PR base> refuses with base_stale_integrate_first.
Exit 0 publishes the pointer; exit 1 prints a refusal and its recovery.

${JQ_OUTPUT_USAGE}`;
function parseAngles(raw: string) {
  let parsed: unknown;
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

const parseValues = (argv: string[]) => parseArgs({ args: argv, options: {
  repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "head-sha": { type: "string" }, harness: { type: "string" },
  "operator-focus-file": { type: "string" }, angles: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
} }).values;

interface Options extends OutputOptions {
  values?: ReturnType<typeof parseValues>;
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

async function emitOrder(options: Options, { cwd = process.cwd(), env, stderr }: CommandContext): Promise<Result> {
  try {
    if (options.error) throw options.error;
    // cast: without a parser error the parser gives the values.
    const values = options.values!;
    const { owner, name } = parseRepoSlug(values.repo);
    const repo = `${owner}/${name}`;
    // cast: the number parser refuses a missing value.
    const pr = parsePrNumber(values.pr!);
    const head = values["head-sha"]?.toLowerCase();
    // cast (`values.gate!`): no list holds a missing gate.
    if (!GATE_NAMES.includes(values.gate!) || !/^[0-9a-f]{40}$/.test(head ?? "")) throw refuse("invalid_gate_round", `--gate must be one of ${GATE_NAMES.join(", ")} and --head-sha 40 hex characters`);
    // cast: the check above refuses a missing gate or head.
    const gate = values.gate!;
    const headSha = head!;
    assertDispatchAdapter(ROLE, values.harness);
    let angles;
    if (values.angles !== undefined) {
      if (gate !== "review") throw refuse("angles_invalid", "--angles is accepted only with --gate review");
      angles = parseAngles(values.angles);
    }
    const checkout = await realpath(resolveRepoRoot(cwd));
    // Before the first write. Only pre_approval_gate needs the base in its head (ADR 0326).
    if (gate === "pre_approval_gate") {
      const { pr: { baseRefName } } = await viewPr({ repo, pr, fields: "baseRefName" }, { env });
      if (!baseRefName) throw refuse("base_unresolved", `PR #${pr} in ${repo} reports no baseRefName`);
      const freshness = await checkBaseFreshness({ base: baseRefName, head: headSha, cwd: checkout, env, trusted: true });
      if (freshness.error === "base_stale_integrate_first") {
        // cast: the stale result holds the recovery.
        throw new WorkOrderRefusal(freshness.error, `head ${headSha} does not contain origin/${baseRefName} (GATE-EXEC-BASE-REFRESH)`, false, (freshness as { recovery?: string }).recovery);
      }
    }
    const tmpRoot = path.join(checkout, "tmp");
    const requiredReads = [];
    if (values["operator-focus-file"] !== undefined) {
      const file = await realpath(path.resolve(cwd, values["operator-focus-file"])).catch(() => null);
      const bytes = file === null ? null : await readFile(file).catch(() => null);
      if (bytes === null) throw refuse("operator_focus_unreadable", `operator focus file ${values["operator-focus-file"]} is not a readable file`);
      // cast: a missing file has no bytes.
      requiredReads.push({ kind: "operator-focus", path: file!, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, before: "round" });
    }
    assertContextReads(ROLE, { requiredReads }, checkout);
    const configResult = await loadDevLoopConfigStrict({ repoRoot: checkout });
    // The template keys its gate-specific steps by `gate:<gate>`: the round pulls only its own gate's steps.
    const keys = [`gate:${gate}`];
    if (gate === "draft_gate") {
      // A failed read keeps the second-model step: the review wrapper reads the labels again before it starts a model.
      const { secondModelLabel, error } = await readFullLabel({ repo, pr });
      // cast: a caught value; the optional read falls back to the value itself.
      if (error) stderr.write(`[emit-gate-coordinator-work-order] warning: could not read PR labels to check for ${SECOND_MODEL_LABEL} (${(error as Error)?.message ?? error}); keeping the second-model step.\n`);
      if (secondModelLabel || error) keys.push("second-model");
    }
    const roleTemplate = await pinRoleTemplate({ role: ROLE, tmpRoot, config: configResult.config, keys });
    // The round's literal directories and agent types: the Bash gate resolves a redirect target only from a literal path.
    const slug = repoSlugFor(repo);
    const round = {
      paths: { context: path.join(tmpRoot, "gate-context", slug, `pr-${pr}`), fanin: path.join(tmpRoot, "gate-fanin", slug, `pr-${pr}`, `${gate}-${headSha}`), judge: path.join(tmpRoot, "gate-judge", slug, `pr-${pr}`, `${gate}-${headSha}`) },
      agentTypes: gateChildAgentTypes(checkout),
    };
    const workOrder = { role: ROLE, operation: "round", target: { repo, pr, checkout }, gate, headSha, ...(angles && { angles }), round, roleTemplate, requiredReads };
    const workOrderRef = `${ROLE}:${repo}#${pr}:${gate}:${headSha}`;
    const executionIdentity = `g${Date.now()}-${randomBytes(4).toString("hex")}`;
    const identity = { workOrderRef, workOrderDigest: workOrderDigest(workOrder), executionIdentity };
    const harness = values.harness;
    const model = harness === "codex" ? null : resolveRoleModel(configResult.config, { role: ROLE, harness });
    const nativeOverrides = harness === "codex" ? resolveRoleDispatch(configResult, { role: ROLE, harness }).nativeOverrides : {};
    const dir = unitDir(tmpRoot, repo, pr, gate, headSha);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `context-${executionIdentity}.md`), render(workOrder, executionIdentity));
    const dispatchPrompt = await publishExecution({ tmpRoot, identity });
    const dispatchPayload = { ...buildDispatchPayload({ role: ROLE, harness, prompt: dispatchPrompt, cwd: checkout, executionIdentity, model }), ...nativeOverrides };
    // The record follows a successful publish, so a failed publish supersedes nothing. The runner checks only selector syntax and conflicts before this operation: an unknown or non-scalar field name is refused only at the output, after the record is replaced.
    const pending = path.join(dir, `current-${executionIdentity}.json`);
    await writeFile(pending, `${JSON.stringify({ ...identity, workOrder })}\n`);
    await rename(pending, path.join(dir, "current.json"));
    return { ok: true, ...identity, dispatchPrompt, dispatchPayload };
  } catch (error: any) {
    stderr.write(`${formatCliError(error)}\n`);
    return { ok: false, refusal: error.refusal ?? "gate_coordinator_emission_failed", error: error.message, recovery: error.recovery ?? RECOVERY };
  }
}

const SHELL: CommandShell<Options, Result> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: emitOrder,
  render: (result, options) => (result.ok ? undefined : options.silent ? "" : `${JSON.stringify(result)}\n`),
  strictPaths: false,
  exitCode: (result, _options, code) => (result.ok ? code : 1),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
