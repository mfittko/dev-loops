#!/usr/bin/env node
/**
 * Coordinator work order adapter. Derives the envelope from the
 * startup resolver output through build-handoff-envelope.mjs and prints the coordinator
 * work order and its digest. It accepts no brief, summary file, overrides or payload JSON. Compact dispatch applies to RESUMED queue and direct entries only; --input is the startup-output path the coordinator reported in its hand-back.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { buildCoordinatorWorkOrder, buildFreshCoordinatorWorkOrder } from "@dev-loops/core/loop/coordinator-work-order";
import { assertConfigLoaded, loadDevLoopConfig, resolveConductorDispatch, resolveRoleModel } from "@dev-loops/core/config";
import { workOrderDigest as digestWorkOrder } from "@dev-loops/core/loop/work-order-digest";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { emittedAt, writeRecord } from "@dev-loops/core/loop/loop-board";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";
import { WorkOrderRefusal, assertDispatchAdapter, buildDispatchPayload, executionIndexPath, materializationHash, publishExecution, registerWorkOrderRole, renderTemplatePullRead } from "../github/_work-order-protocol.mjs";
import { assertContextReads, pinRoleTemplate } from "../github/_role-template.mjs";
import { repoSlugFor } from "../github/_gate-artifact-paths.mjs";
import { assertTmpRootOutsideLinkedWorktree, gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { buildHandoffEnvelopeCli } from "./build-handoff-envelope.mjs";
import { ROUTINE_BOUNDARY_CAP } from "./_coordinator-handback.mjs";
import { OperatorFocusRefusal, operatorFocusDigestEntry, readOperatorFocusFile } from "./_operator-focus.mjs";

const USAGE = `Usage: emit-coordinator-work-order.mjs --input <startup-output path> [--repo <owner/name>] [--harness <claude|pi|codex> --entry <queue|direct> [--tmp-root <path>] [--operator-focus-file <path>]]
       emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> (--issue <n> [--lightweight | --ux-refine] | --pr <n> [--review | --ui-review] | --spike <path> | --plan-file <path> | --lightweight --lightweight-text <text>) [--auto] [--tmp-root <path>] [--operator-focus-file <path>]
       emit-coordinator-work-order.mjs --entry fresh --harness <claude|pi|codex> --repo <owner/name> --triage-draft <path> [--tmp-root <path>] [--operator-focus-file <path>]
A draft start (--triage-draft) names the draft of one finding before it is filed (ARTIFACT-TRIAGE-START-ORDER). It runs no loop startup and takes no other start or route flag. Its absolute path is startup.triageDraft, and the unit is keyed draft- and 16 hex of the sha256 of that path.
--operator-focus-file <path> (every entry, with --harness) validates the orchestrator's focus file (GATE-EXEC-OPERATOR-FOCUS), writes a normalized copy next to the unit and stores operatorFocus { path, round?, items? } in the order. The focus bytes change the digest and so the unit; a malformed file refuses before materialization.
Derives the coordinator work order from the resolved handoff envelope. The order names no file allowlist.
A fresh entry (--entry fresh) has no startup output: its context holds the target, the route flags (--review, --ui-review, --ux-refine, --lightweight, --auto) and the start values as the typed startup field and no handoff, and the role template tells the coordinator to run loop startup itself with those flags. The start is exactly one of --issue, --pr, --spike, --plan-file or an issue-less --lightweight, the same exclusions as loop startup. A --spike or --plan-file start carries its path (resolved against the working directory) as startup.spike or startup.planFile. An issue-less --lightweight start needs --lightweight-text <text>, an input of this emitter only because loop startup takes no text: the context carries it as startup.lightweightText, the task of the coordinator, and the text is required and refused anywhere else. The context also carries startup.lightweightKey (light- and 16 hex of the sha256 of the trimmed text), which the coordinator passes as loop startup --lightweight-key; the caller cannot supply it. The unit of such a start is keyed by spike-, plan- or light- and 16 hex of the sha256 of the path or the trimmed text, in place of the number: the same start emitted again supersedes the earlier unit and another path or text is another unit. A --ux-refine start is keyed ux-<n> by its issue number: it never supersedes the implementation unit of the issue, and a second --ux-refine start for the issue supersedes the first. Every refusal carries a recovery.
The order pins each handoff required read (kind, path, sha256, bytes) and, when materialized, its role template, stored under <tmp-root>/role-templates/ (ADR 2482).
With --harness and --entry it also materializes the order under <tmp-root>/coordinator-work-orders/ (one order-<executionIdentity>.md per execution)
(default: the main checkout's tmp/) and prints {ok,workOrderRef,workOrderDigest,executionIdentity,
dispatchPrompt,dispatchPayload,planPath}. Dispatch dispatchPayload unchanged. A changed order has a new
digest and ref; a resume re-emits the same ref under a fresh execution identity. Any other harness refuses.
Supervision (MAIN-AGENT-PI-LANE-HANDOFF): an order that Claude Code emits with --harness pi holds supervised.routineBoundaryCap (1 when the newest order of the unit is supervised, else 3).
Outside Claude Code a unit whose newest order is supervised refuses with supervised_lane before any write.
Codex emits {task_name,message,fork_turns:"none"} plus non-null native model/reasoning_effort
from models.harnesses.codex.conductor. The claude and pi payloads add the config-resolved dev-loop role
model when it is non-null. Config errors stop before materialization for codex, claude and pi; native rejection
must stop dispatch without dropping overrides or launching an inherited replacement.
After the exact pull, verify/read codexBootstrap
contracts from the emitting toolchain before scoped work. Native dispatch has no cwd argument.
${JQ_OUTPUT_USAGE}
Stdout: {ok:true,workOrder,workOrderDigest} on success, {ok:false,refusal?,error,detail?,recovery?} on failure (refusal is unsupported_adapter, invalid_entry, pr_not_open or supervised_lane for a refused emit) (nothing under --silent).
A failure ignores --fields and --jq.
Exit codes: 0 emitted, 1 refused or runtime failure, 2 invalid --jq/--fields usage on success output.`;

// ref = coordinator:<owner/repo>#<unit key>:<entry>:<12 hex of the digest>; executionIdentity = c<emit ms>-<8 hex>.
// The unit key is the issue or PR number, ux-<n> for a --ux-refine start, or spike-|plan-|light-|draft- and 16 hex of the sha256 of the start (see unitKey).
const COORDINATOR_REF_RE = /^coordinator:([^/\s#]+\/[^/\s#]+)#(\d+|ux-\d+|(?:spike|plan|light|draft)-[0-9a-f]{16}):(queue|direct|fresh):([0-9a-f]{12})$/;
const ENTRIES = ["queue", "direct", "fresh"];
const FRESH_ONLY_OPTIONS = ["issue", "pr", "spike", "plan-file", "review", "ui-review", "ux-refine", "lightweight", "lightweight-text", "auto", "triage-draft"];
const HELP_RECOVERY = "run `dev-loops-run scripts/loop/emit-coordinator-work-order.mjs --help` and re-run the emitter with one of its forms";
const TOOLCHAIN_ROOT = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const SUPERVISED_LANE_RECOVERY = "In a lane that Claude Code handed over, start no work and send one stop report to the orchestrator. In every other case, run the same command in a Claude Code session on this host and account.";

/** The unit key of a work order: its issue or PR number, or, for a start with neither, `startup.lightweightKey` or a hash of the spike path or the plan-file path (never a number, always filesystem-safe). */
function unitKey({ target, startup = {} }) {
  if (startup.uxRefine && target.issue) return `ux-${target.issue}`; // read-only start: never supersedes the implementation unit of the issue
  if (target.issue ?? target.pr) return String(target.issue ?? target.pr);
  if (startup.lightweightKey) return startup.lightweightKey;
  const [kind, value] = startup.spike !== undefined ? ["spike", startup.spike] : startup.triageDraft !== undefined ? ["draft", startup.triageDraft] : ["plan", startup.planFile];
  return `${kind}-${materializationHash(value).slice("sha256:".length, "sha256:".length + 16)}`;
}

const unitDir = (tmpRoot, repo, n, entry, hex) => path.join(tmpRoot, "coordinator-work-orders", repoSlugFor(repo), String(n), `${entry}-${hex}`);
const orderPath = (dir, executionIdentity) => path.join(dir, `order-${executionIdentity}.md`);
// One record per target names the unit its latest emission published (ADR 2482, A11): an execution of another unit of the target refuses as superseded.
const currentPath = (tmpRoot, repo, n) => path.join(tmpRoot, "coordinator-work-orders", repoSlugFor(repo), String(n), "current.json");

export function renderCoordinatorWorkOrder(workOrder, executionIdentity) {
  return `# Coordinator work order (ADR 0106)

${renderTemplatePullRead(workOrder.roleTemplate, executionIdentity)}\`\`\`json
${JSON.stringify(workOrder, null, 2)}
\`\`\`
`;
}

export function buildCoordinatorDispatchPayload({ harness, dispatchPrompt, cwd, executionIdentity, nativeOverrides = {}, model = null, pr = null, issue = null }) {
  const payload = buildDispatchPayload({ role: "coordinator", harness, prompt: dispatchPrompt, cwd, executionIdentity, model, unit: pr ? `PR ${pr}` : issue ? `issue ${issue}` : null });
  return harness === "codex" ? { ...payload, ...nativeOverrides } : payload;
}

/** Pin each repository-relative handoff read to its bytes in the emitting toolchain (ADR 2482), or undefined when a path is not a plain relative one (the builder refuses it by name). */
async function pinHandoffReads(paths) {
  if (!Array.isArray(paths) || paths.some((rel) => typeof rel !== "string" || path.isAbsolute(rel) || path.normalize(rel).startsWith(".."))) return undefined;
  return Promise.all(paths.map(async (rel) => {
    const bytes = await readFile(path.join(TOOLCHAIN_ROOT, rel)).catch(() => null);
    if (bytes === null) throw new WorkOrderRefusal("required_read_unreadable", `handoff required read ${rel} is not readable under the emitting toolchain ${TOOLCHAIN_ROOT}`, false, `operator: restore ${rel} in the emitting toolchain or drop it from the handoff required reads, then re-run the emitter`);
    return { kind: "handoff-read", path: rel, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, required: true, before: "coordinate" };
  }));
}

// Emitter-owned data keeps the renderer compatible with a native child's inherited checkout.
function codexBootstrap(cwd) {
  const contracts = ["agents/dev-loop.agent.md", "skills/docs/copilot-loop-operations.md", "skills/docs/main-agent-contract.md"].map((relativePath) => {
    const absolutePath = path.join(TOOLCHAIN_ROOT, relativePath);
    if (realpathSync(absolutePath) !== absolutePath || !statSync(absolutePath).isFile()) throw new Error(`Codex bootstrap contract is not a regular emitting-toolchain file: ${absolutePath}`);
    const bytes = readFileSync(absolutePath);
    if (!bytes.length) throw new Error(`Codex bootstrap contract is empty: ${absolutePath}`);
    return { path: relativePath, absolutePath, digest: createHash("sha256").update(bytes).digest("hex"), required: true };
  });
  const processCwd = realpathSync(cwd);
  const git = (...args) => execFileSync("git", ["-C", processCwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: gitEnvNoDirOverrides() }).trim();
  const repositoryRoot = realpathSync(git("rev-parse", "--show-toplevel"));
  return {
    version: 1, toolchainRoot: TOOLCHAIN_ROOT, contracts,
    cwd: { processCwd, repositoryRoot, branch: git("branch", "--show-current") },
  };
}

/** Materialize one coordinator order under `tmpRoot` and index a fresh execution identity for it. */
export async function materializeCoordinatorWorkOrder({ workOrder, workOrderDigest, entry, tmpRoot, executionIdentity = `c${Date.now()}-${randomBytes(4).toString("hex")}` }) {
  if (!ENTRIES.includes(entry)) throw new WorkOrderRefusal("invalid_entry", `--entry must be one of ${ENTRIES.join(", ")}, got ${entry}`, false, `operator: rerun the emitter with --entry ${ENTRIES.join(", ")} (one of them)`);
  const { repo } = workOrder.target;
  const n = unitKey(workOrder);
  const hex = workOrderDigest.slice("sha256:".length, "sha256:".length + 12);
  const dir = unitDir(tmpRoot, repo, n, entry, hex);
  // The context names the bound template pull line with this execution's identity (ADR 2482), so each execution of one unit has its own order file.
  const text = renderCoordinatorWorkOrder(workOrder, executionIdentity);
  const promptPath = orderPath(dir, executionIdentity);
  const planPath = path.join(dir, "plan.json");
  const identity = { workOrderRef: `coordinator:${repo}#${n}:${entry}:${hex}`, workOrderDigest, executionIdentity };
  await mkdir(dir, { recursive: true });
  // Atomic (temp + rename): a concurrent pull never reads a half-written file.
  const writeAtomic = async (target, body) => {
    const tempPath = `${target}.tmp-${executionIdentity}`;
    await writeFile(tempPath, body, "utf8");
    await rename(tempPath, target);
  };
  await writeAtomic(promptPath, text);
  // The plan holds no execution identity: a resume re-emits identical bytes.
  await writeAtomic(planPath, `${JSON.stringify({ workOrderRef: identity.workOrderRef, workOrderDigest, workOrder }, null, 2)}\n`);
  const dispatchPrompt = await publishExecution({ tmpRoot, identity });
  // The record follows a successful publish, so a failed emission supersedes nothing.
  // The identity holds the emission time, which `loop board` compares with the hand-back and gate state records.
  await writeAtomic(currentPath(tmpRoot, repo, n), `${JSON.stringify({ workOrderRef: identity.workOrderRef, executionIdentity })}\n`);
  return { ...identity, dispatchPrompt, planPath };
}

/**
 * True when the newest order of the unit is supervised (ADR 4883). A unit is its own folder. A pull request order also
 * belongs to each issue unit whose `board-handback.json` names that pull request; sibling issues never join each other. The copy that wins is the latest emission in any
 * `current.json` of the unit over all checkouts. Local files only; a missing or unreadable record counts as not supervised.
 */
async function newestOrderIsSupervised(tmpRoots, workOrder) {
  const { target, startup } = workOrder;
  const key = unitKey(workOrder);
  // A --ux-refine unit is its own folder and joins nothing.
  const own = startup?.uxRefine ? [key] : [key, target.issue, target.pr].filter(Boolean).map(String);
  const repoDir = (tmpRoot) => path.dirname(path.dirname(currentPath(tmpRoot, target.repo, key)));
  const readJson = (file) => readFile(file, "utf8").then(JSON.parse).catch(() => null);
  const joins = []; // [issue folder, pull request folder] of each hand-back record
  for (const tmpRoot of tmpRoots) {
    for (const n of await readdir(repoDir(tmpRoot)).catch(() => [])) {
      if (!/^\d+$/.test(n)) continue; // only issue and pull request folders join
      const pr = (await readJson(path.join(repoDir(tmpRoot), n, "board-handback.json")))?.pr;
      if (pr && String(pr) !== n) joins.push([n, String(pr)]);
    }
  }
  // One hop only: following a pull request back to its other issues would join siblings.
  const unit = new Set([...own, ...joins.flatMap(([n, pr]) => (own.includes(n) ? [pr] : own.includes(pr) ? [n] : []))]);
  let newest = null;
  for (const tmpRoot of tmpRoots) {
    for (const n of unit) {
      const current = await readJson(currentPath(tmpRoot, target.repo, n));
      const match = COORDINATOR_REF_RE.exec(current?.workOrderRef ?? "");
      if (!match) continue;
      const at = emittedAt(current.executionIdentity) ?? 0;
      if (newest && at < newest.at) continue;
      newest = { at, planPath: path.join(unitDir(tmpRoot, match[1], match[2], match[3], match[4]), "plan.json") };
    }
  }
  return newest !== null && Boolean((await readJson(newest.planPath))?.workOrder?.supervised);
}

/**
 * Record an accepted hand-back beside the `current.json` of its work order, for `loop board` and the
 * unit join of this emitter (ADR 4883): no gate, merge or claim reads it. The tmp root that indexes the execution holds the record.
 */
export async function recordCoordinatorHandback({ execution, tmpRoots, packet, recordIo }) {
  for (const tmpRoot of tmpRoots) {
    const indexed = await readFile(executionIndexPath(tmpRoot, execution), "utf8").then(JSON.parse).catch(() => null);
    const match = COORDINATOR_REF_RE.exec(indexed?.workOrderRef ?? "");
    if (!match) continue;
    const { pr = null, status, nextAction, openQuestions = [] } = packet;
    // A coordinator may keep its own packet as handback.json in this directory.
    const file = path.join(path.dirname(currentPath(tmpRoot, match[1], match[2])), "board-handback.json");
    const recorded = await readFile(file, "utf8").then(JSON.parse).catch(() => null);
    if (emittedAt(recorded?.executionIdentity) > emittedAt(execution)) return;
    await writeRecord(file, { executionIdentity: execution, at: new Date().toISOString(), pr, status, nextAction, openQuestions }, recordIo);
    return;
  }
}

// Coordinator adapter: the ref names the unit directory; the execution index binds an execution identity to the ref.
async function locateCoordinatorUnit({ ref, digest, execution, tmpRoots, pull = false }) {
  const match = COORDINATOR_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, n, entry, hex] = match;
  for (const tmpRoot of tmpRoots) {
    const planPath = path.join(unitDir(tmpRoot, repo, n, entry, hex), "plan.json");
    const plan = await readFile(planPath, "utf8").then(JSON.parse).catch((err) => {
      if (err?.code === "ENOENT") return null;
      throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator plan ${planPath} is unreadable; re-emit the coordinator work order`);
    });
    if (!plan || plan.workOrderRef !== ref) continue;
    // A later emission for the target with another ref superseded this unit; a target without a record (an older emission, ENOENT) stays valid. Any other read, parse or shape failure refuses.
    const currentFile = currentPath(tmpRoot, repo, n);
    const badCurrent = (why) => new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator current record ${currentFile} ${why}; re-emit the coordinator work order`, false, "re-emit the coordinator work order with its emitter, then dispatch the new pointer");
    const current = await readFile(currentFile, "utf8").then(JSON.parse).catch((err) => {
      if (err?.code === "ENOENT") return undefined;
      throw badCurrent("is unreadable");
    });
    if (current !== undefined && typeof current?.workOrderRef !== "string") throw badCurrent("names no workOrderRef");
    if (current !== undefined && current.workOrderRef !== ref) continue;
    const indexed = await readFile(executionIndexPath(tmpRoot, execution), "utf8").then(JSON.parse).catch(() => null);
    // A plan that kept its reference but lost its order cannot render: refuse by name, not with a TypeError.
    let rendered;
    try { rendered = materializationHash(renderCoordinatorWorkOrder(plan.workOrder, execution)); } catch {
      throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator plan ${planPath} has no renderable workOrder; re-emit the coordinator work order`);
    }
    // Each pinned handoff read must still hold its pinned bytes under the toolchain root the order recorded (where pinHandoffReads read it); a changed read refuses before any context prints.
    const readsRoot = plan.workOrder.roleTemplate?.toolchainRoot ?? TOOLCHAIN_ROOT;
    // Only the pull checks them: hand-back acceptance (verifyExecutionReceipts) keeps its receipt and supersession checks without re-hashing.
    for (const read of pull ? plan.workOrder.handoff?.requiredReads ?? [] : []) {
      if (typeof read?.sha256 !== "string") continue;
      const bytes = await readFile(path.join(readsRoot, read.path)).catch(() => null);
      if (bytes === null || createHash("sha256").update(bytes).digest("hex") !== read.sha256 || bytes.length !== read.bytes) {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `coordinator pinned read ${read.path} no longer matches its pinned sha256 or byte count under ${readsRoot}`, false, "re-emit the coordinator work order with its emitter, then dispatch the new pointer");
      }
    }
    return {
      workOrder: plan.workOrder, workOrderDigest: plan.workOrderDigest, executionIdentity: indexed?.workOrderRef === ref ? execution : null,
      materializationPath: orderPath(unitDir(tmpRoot, repo, n, entry, hex), execution), materializationHash: rendered, subject: { repo, target: /^\d+$/.test(n) ? Number(n) : n, entry },
    };
  }
  return null;
}

registerWorkOrderRole("coordinator", {
  locate: locateCoordinatorUnit,
  validate: (order) => order.operation !== "coordinate" ? "coordinator work order operation must be coordinate"
    : order.entry === "fresh" ? (typeof order.target?.repo !== "string" ? "fresh coordinator work order names no target repo" : null)
      : typeof order.handoff?.target !== "object" || typeof order.handoff?.nextAction !== "string" || !order.handoff.nextAction ? "coordinator work order has no handoff target and nextAction"
        : null,
});

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), env = process.env } = {}) {
  let values;
  const options = {
    input: { type: "string" }, repo: { type: "string" }, issue: { type: "string" }, pr: { type: "string" },
    harness: { type: "string" }, entry: { type: "string" }, "tmp-root": { type: "string" }, "operator-focus-file": { type: "string" },
    review: { type: "boolean" }, "ui-review": { type: "boolean" }, "ux-refine": { type: "boolean" }, lightweight: { type: "boolean" }, auto: { type: "boolean" },
    spike: { type: "string" }, "plan-file": { type: "string" }, "lightweight-text": { type: "string" }, "triage-draft": { type: "string" },
    help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS,
  };
  // One failure shape: {ok:false,refusal?,error,recovery?} on stdout unless --silent; --fields and --jq never apply to a failure.
  const fail = (error, stderrText, refusal, detail, recovery) => {
    // Without parsed values, scan argv itself: a missing option value would make a non-strict parse swallow --silent.
    const terminator = argv.indexOf("--");
    const silent = values?.silent ?? argv.slice(0, terminator < 0 ? undefined : terminator).some((a) => a === "--silent" || a === "-s");
    if (!silent) stdout.write(`${JSON.stringify({ ok: false, ...(refusal ? { refusal } : {}), error, ...(detail ? { detail } : {}), recovery })}\n`);
    stderr.write(`${stderrText}\n`);
    return 1;
  };
  try {
    ({ values } = parseArgs({ args: argv, options }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    const fresh = values.entry === "fresh";
    if (fresh ? values.input || !values.harness : !values.input) {
      return fail(fresh ? "--entry fresh takes --harness and one start (--repo with --issue, --pr, --spike, --plan-file, --triage-draft or an issue-less --lightweight), and no --input" : "--input is required", USAGE, undefined, undefined, HELP_RECOVERY);
    }
    if (!fresh && FRESH_ONLY_OPTIONS.some((option) => values[option] !== undefined)) return fail("--issue, --pr, --spike, --plan-file, --review, --ui-review, --ux-refine, --lightweight, --lightweight-text, --auto and --triage-draft apply only to --entry fresh", USAGE, undefined, undefined, HELP_RECOVERY);
    if (Boolean(values.harness) !== Boolean(values.entry)) return fail("--harness and --entry go together", USAGE, undefined, undefined, HELP_RECOVERY);
    if (values.harness) assertDispatchAdapter("coordinator", values.harness); // refuse before input consumption or materialization
    if (values["operator-focus-file"] === "") return fail("--operator-focus-file must not be an empty value", USAGE, undefined, undefined, "pass the path of the operator focus file, or omit the flag");
    if (values["operator-focus-file"] !== undefined && !values.harness) return fail("--operator-focus-file needs --harness and --entry: the focus rides the materialized order", USAGE, undefined, undefined, HELP_RECOVERY);
    // A malformed focus file refuses here, before any materialization.
    const focus = await readOperatorFocusFile(values["operator-focus-file"] && path.resolve(cwd, values["operator-focus-file"])).catch((error) => {
      if (!(error instanceof OperatorFocusRefusal)) throw error;
      throw new WorkOrderRefusal("invalid_operator_focus", error.message, false, `run \`dev-loops-run cli/index.mjs gate check-operator-focus --operator-focus-file ${values["operator-focus-file"]}\`, fix the file, then emit again`);
    });
    if (values.entry && !ENTRIES.includes(values.entry)) throw new WorkOrderRefusal("invalid_entry", `--entry must be one of ${ENTRIES.join(", ")}, got ${values.entry}`, false, `operator: rerun the emitter with --entry ${ENTRIES.join(", ")} (one of them)`);
    const dispatchConfig = values.harness === "codex" || values.harness === "claude" || values.harness === "pi"
      ? assertConfigLoaded(await loadDevLoopConfig({ repoRoot: resolveRepoRoot(cwd) })) : null;
    const nativeOverrides = values.harness === "codex" ? resolveConductorDispatch(dispatchConfig, { harness: "codex" }).nativeOverrides : {};
    const model = values.harness === "claude" || values.harness === "pi" ? resolveRoleModel(dispatchConfig.config, { role: "dev-loop", harness: values.harness }) : null;
    const absolute = (p) => (p === undefined || p.trim() === "" ? p : path.resolve(cwd, p)); // a blank path stays blank: the builder refuses it
    const asCount = (text) => (text === undefined ? undefined : /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN);
    const envelope = fresh ? null : await buildHandoffEnvelopeCli({ inputPath: values.input, repo: values.repo });
    const bootstrap = values.harness === "codex" ? codexBootstrap(cwd) : undefined;
    const built = fresh
      ? buildFreshCoordinatorWorkOrder({ repo: values.repo, issue: asCount(values.issue), pr: asCount(values.pr), startup: Object.fromEntries([
        ["review", values.review], ["uiReview", values["ui-review"]], ["uxRefine", values["ux-refine"]], ["lightweight", values.lightweight], ["auto", values.auto],
        // `loop startup` resolves a path against its cwd (path.resolve); the context carries the absolute path so the coordinator's cwd cannot change the start.
        ["spike", absolute(values.spike)], ["planFile", absolute(values["plan-file"])], ["lightweightText", values["lightweight-text"]?.trim()], ["triageDraft", absolute(values["triage-draft"])],
      ].filter(([, value]) => value !== undefined && value !== false)) })
      : buildCoordinatorWorkOrder({ envelope, pinnedReads: await pinHandoffReads(envelope?.requiredReads) });
    let workOrder = bootstrap ? { ...built.workOrder, codexBootstrap: bootstrap } : built.workOrder;
    let workOrderDigest = values.harness === "codex" ? digestWorkOrder(workOrder) : built.workOrderDigest;
    const out = { ok: true, workOrder, workOrderDigest };
    if (values.harness) {
      let tmpRoot = resolveGateArtifactTmpRoot(cwd);
      if (values["tmp-root"]) {
        tmpRoot = path.resolve(cwd, values["tmp-root"]);
        assertTmpRootOutsideLinkedWorktree(tmpRoot, resolveRepoRoot(cwd));
        // The pointer names this root only when the safe root check passes, and the pull scans only listed checkouts' tmp directories.
        const allowed = resolveLedgerCheckouts(cwd).map((root) => realpathNearestExisting(path.join(root, "tmp")));
        if (!allowed.includes(realpathNearestExisting(tmpRoot))) throw new WorkOrderRefusal("invalid_tmp_root",`--tmp-root ${tmpRoot} is not a checkout's tmp root (${allowed.join(", ")}); the pull cannot find an order elsewhere, so omit --tmp-root or pass one of these`, false, "operator: rerun the emitter without --tmp-root, or with the tmp directory of one listed checkout");
      }
      // Supervision of a lane that Claude Code hands to Pi (ADR 4883). The check runs before the first write.
      const claude = resolveRuntimeHarness(env) === "claude";
      const supervised = claude && values.harness !== "pi" ? false
        : await newestOrderIsSupervised([...new Set([tmpRoot, ...resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp"))])], workOrder);
      if (!claude && supervised) throw new WorkOrderRefusal("supervised_lane", "the newest coordinator work order of this unit is supervised: only a Claude Code session creates the next one", false, SUPERVISED_LANE_RECOVERY);
      const marked = claude && values.harness === "pi";
      if (marked) workOrder = { ...workOrder, supervised: { routineBoundaryCap: supervised ? 1 : ROUTINE_BOUNDARY_CAP } };
      // The context pins its stored role template, so its digest covers the template digest (ADR 2482).
      const keys = [...(fresh ? ["entry:fresh"] : []), `harness:${values.harness}`, ...(marked ? ["supervised"] : [])];
      workOrder = { ...workOrder, suggestedReads: [], roleTemplate: await pinRoleTemplate({ role: "coordinator", tmpRoot, keys }) };
      // The normalized copy is named by its own bytes, so the path never depends on the digest that pins `round` and `items`.
      if (focus) {
        const text = `${JSON.stringify(focus)}\n`;
        const focusPath = path.join(tmpRoot, "coordinator-work-orders", repoSlugFor(workOrder.target.repo), unitKey(workOrder), `operator-focus-${materializationHash(text).slice(7, 23)}.json`);
        await mkdir(path.dirname(focusPath), { recursive: true });
        const tempPath = `${focusPath}.tmp-${randomBytes(4).toString("hex")}`;
        await writeFile(tempPath, text);
        await rename(tempPath, focusPath);
        workOrder = { ...workOrder, operatorFocus: { path: focusPath, ...focus }, ...operatorFocusDigestEntry(focus) };
      }
      assertContextReads("coordinator", { requiredReads: workOrder.handoff?.requiredReads ?? [], suggestedReads: workOrder.suggestedReads }, resolveRepoRoot(cwd));
      workOrderDigest = digestWorkOrder(workOrder);
      const unit = await materializeCoordinatorWorkOrder({ workOrder, workOrderDigest, entry: values.entry, tmpRoot });
      const { workOrderRef, executionIdentity, dispatchPrompt, planPath } = unit;
      return emitResult({ ok: true, workOrderRef, workOrderDigest, executionIdentity, dispatchPrompt, dispatchPayload: buildCoordinatorDispatchPayload({ harness: values.harness, dispatchPrompt, cwd, executionIdentity, nativeOverrides, model, pr: workOrder.target.pr, issue: workOrder.target.issue }), planPath },
        { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
    }
    return emitResult(out, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), formatCliError(err), err?.refusal ?? err?.reason, err?.detail, err?.recovery);
  }
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
