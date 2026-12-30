#!/usr/bin/env node
/**
 * wait-for-gate-units.mjs — the Claude Code join for a gate round's dispatched
 * units (GATE-EXEC-WAVE-JOIN). One foreground process: it re-checks every
 * pending unit every 2 s until all are done, the round is retired, or the
 * timeout is reached. It makes no network call. Its one write is the PR runner
 * claim heartbeat during a plan wait (as probe-ci-status does), which needs a
 * resolvable run id. Its one spawn is the read-only `git worktree list` behind
 * resolveGateArtifactTmpRoot when no receipt root is injected.
 *
 * The count unit is the dispatch unit (one entry of the emit plan's `units`).
 * A review unit is done when its pull receipt verifies and every covered angle
 * has a post-pull result that this execution stamped; a `blocked` result counts without a stamp
 * (unitDelivery, which consolidate-fanin.mjs also calls). The judge unit is done when every one of its outputRefs verifies with role `judge`.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mts";
import { unitDelivery } from "../github/_work-order-protocol.mts";
import { CHECKPOINT_SENTINEL_PREFIX } from "../github/verify-fresh-review-context.mts";
import { ANY_SCOPE, findRetirementAfter } from "@dev-loops/core/loop/gate-round-retirement";
import { resolveGateArtifactTmpRoot } from "./_repo-root-resolver.mts";
import { ensureAsyncRunnerOwnership } from "./_pr-runner-coordination.mts";
import { WATCH_HEARTBEAT_MS } from "../github/_watch-heartbeat.mts";

export const DEFAULT_TIMEOUT_MS = 540000;
export const MAX_TIMEOUT_MS = 570000;
export const RECHECK_INTERVAL_MS = 2000;
export const ARTIFACT_STABLE_MS = 10000;
const EXIT = { all_done: 0, timeout: 2, pending: 2, round_retired: 3 };

const USAGE = `Usage: wait-for-gate-units.mjs (--emit-plan <path> [--unit <scope>]... | --judge-plan <path>) [--tmp-root <dir>] [--timeout <seconds>]
       wait-for-gate-units.mjs --artifact <path> --after <path> [--timeout <seconds>]
Block in one foreground process until the round's dispatched units are done.
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP): a longer --timeout returns pending (exit 2) with a \`reissue\` command carrying the remaining --timeout; run it.
Outcomes (JSON on stdout): all_done (exit 0), timeout (exit 2), pending (exit 2), round_retired (exit 3; a whole-round record, or a scoped body-only-rerun record naming any waited unit, ends the whole wait, so stop the round and re-emit). Invalid input: ok false, exit 1.
  --emit-plan <path>   the round's <gate>-<headSha>.emit-plan.json; waits on every unit unless --unit narrows it
  --unit <scope>       repeatable; restrict the wait to these unit scopes
  --judge-plan <path>  the round's judge-emit-plan.json; waits on the one judge unit
  --artifact <path>    single-unit join (COORDINATOR-SINGLE-CHILD-JOIN): waits until this file parses as JSON and carries its terminal field (outcome, or headSha on a fixer handoff), or, with no terminal field, stays unchanged for ${ARTIFACT_STABLE_MS / 1000} seconds; excludes the plan flags and --tmp-root. For a full-phase fixer pass its joinRef (the review-body report, else the outputRef \`{ headSha }\` handoff).
  --after <path>       required with --artifact: an absolute path to a file written before the dispatch (the emitted fixer plan). An --artifact older than it is pending and the result reports stale: true.
  --tmp-root <dir>     tmp root with the sentinels and retirement records (default: the nearest tmp directory above the plan path, else the gate tmp root resolved from the current directory; omit it)
  --timeout <seconds>  0 to ${MAX_TIMEOUT_MS / 1000} (default ${DEFAULT_TIMEOUT_MS / 1000}; 0 = single immediate check)`;

interface WaitOptions {
  artifact?: string;
  after?: string;
  emitPlan?: string;
  judgePlan?: string;
  units?: string[];
  tmpRoot?: string;
  timeoutMs?: number;
  receiptTmpRoot?: string;
  now?: () => number;
  delay?: (ms: number) => Promise<unknown>;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  ensureOwnership?: typeof ensureAsyncRunnerOwnership;
}
type Role = "judge" | "review";
interface Unit {
  scope: string;
  angles: string[];
  outputRefs: string[];
  workOrderRef: string;
  workOrderDigest: string;
  executionIdentity: string;
}
interface Seen { stale?: boolean; raw?: string; since?: number }

export function parseWaitArgs(argv: readonly string[]): WaitOptions & { help?: boolean; jq?: string; fields?: string; silent?: boolean } {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean", short: "h" },
        "emit-plan": { type: "string" },
        unit: { type: "string", multiple: true },
        "judge-plan": { type: "string" },
        artifact: { type: "string" },
        after: { type: "string" },
        "tmp-root": { type: "string" },
        timeout: { type: "string" },
        ...JQ_OUTPUT_PARSE_OPTIONS,
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) return { help: true };
  const timeoutMs = resolveTimeoutMs({ timeout: values.timeout }) ?? DEFAULT_TIMEOUT_MS;
  if (timeoutMs > MAX_TIMEOUT_MS) throw new Error(`--timeout must be at most ${MAX_TIMEOUT_MS / 1000} seconds`);
  if (values.after !== undefined && values.artifact === undefined) throw new Error("--after applies only to --artifact; drop --after, or pass --artifact <absolute hand-back path>");
  if (values.artifact !== undefined) {
    if (values["emit-plan"] !== undefined || values["judge-plan"] !== undefined || values.unit !== undefined || values["tmp-root"] !== undefined) throw new Error("--artifact excludes --emit-plan, --judge-plan, --unit and --tmp-root");
    if (values.artifact.trim() === "" || values.artifact !== values.artifact.trim() || !path.isAbsolute(values.artifact)) throw new Error("--artifact must be a non-empty absolute path; pass the child's absolute hand-back path");
    if (values.after === undefined || values.after.trim() === "" || values.after !== values.after.trim() || !path.isAbsolute(values.after)) throw new Error("--artifact requires --after <absolute path> of a file written before the dispatch (the emitted fixer plan); a stale hand-back from an earlier dispatch would otherwise read as done. Re-run with --after");
    if (path.resolve(values.after) === path.resolve(values.artifact)) throw new Error("--after must differ from --artifact: the hand-back would always look current. Pass --after <absolute path> of a file written before the dispatch (the emitted fixer plan)");
    return { artifact: values.artifact, after: values.after, timeoutMs, jq: values.jq, fields: values.fields, silent: values.silent };
  }
  if ((values["emit-plan"] === undefined) === (values["judge-plan"] === undefined)) throw new Error("pass exactly one of --emit-plan, --judge-plan and --artifact");
  if (values["judge-plan"] !== undefined && values.unit !== undefined) throw new Error("--unit applies only to --emit-plan");
  if (values["tmp-root"] !== undefined && (values["tmp-root"].trim() === "" || values["tmp-root"] !== values["tmp-root"].trim())) throw new Error("--tmp-root must be a non-empty path with no surrounding whitespace; omit the flag to use the round's own gate tmp root");
  return { emitPlan: values["emit-plan"], judgePlan: values["judge-plan"], units: values.unit, tmpRoot: values["tmp-root"] ?? planTmpRoot((values["emit-plan"] ?? values["judge-plan"])!), timeoutMs, jq: values.jq, fields: values.fields, silent: values.silent };
}

// The round's sentinels and retirement records sit under the tmp that holds its plan (a linked worktree's tmp, not the main checkout's).
function planTmpRoot(planPath: string) {
  for (let dir = path.dirname(path.resolve(planPath)); dir !== path.dirname(dir); dir = path.dirname(dir)) if (path.basename(dir) === "tmp") return dir;
  return resolveGateArtifactTmpRoot(process.cwd());
}

async function readPlan(planPath: string) {
  let plan;
  try { plan = JSON.parse(await readFile(planPath, "utf8")); } catch (error: any) {throw new Error(`plan ${planPath} is unreadable or malformed: ${error.message}`); }
  if (plan === null || typeof plan !== "object") throw new Error(`plan ${planPath} is not a JSON object`);
  return plan;
}

const nonEmpty = (value: unknown) => typeof value === "string" && value.length > 0;
function requireIdentity(source: any, label: string) {
  for (const field of ["workOrderRef", "workOrderDigest", "executionIdentity"]) {
    if (!nonEmpty(source?.[field])) throw new Error(`${label} carries no compact work-order ${field}`);
  }
}
function requireRound(gate: unknown, headSha: unknown) {
  if (!nonEmpty(gate)) throw new Error("plan carries no gate");
  if (typeof headSha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(headSha)) throw new Error("plan carries no 40- or 64-hex headSha");
}

/** Normalize a plan into { gate, headSha, role, units: [{ scope, angles, outputRefs, receipt query }] }. */
function selectUnits({ plan, judge, wanted }: { plan: any; judge: boolean; wanted: string[] | undefined }): { gate: string; headSha: string; role: Role; target: any; units: Unit[] } {
  const compact = (unit: any) => ({ workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity });
  if (judge) {
    const { gate, headSha } = plan.workOrder?.roundIdentity ?? {};
    const refs = plan.workOrder?.outputRefs;
    requireIdentity(plan, "judge plan");
    requireRound(gate, headSha);
    if (!Array.isArray(refs) || refs.length === 0 || !refs.every((ref) => typeof ref === "string")) throw new Error("judge plan carries no compact work-order reference or verdict outputRefs");
    const angles = refs.map((_: unknown, index: number) => (index === 0 ? "judge" : index === 1 ? "spec-authority" : `artifact-${index}`));
    return { gate, headSha, role: "judge", target: plan.workOrder?.target, units: [{ scope: "judge", angles, outputRefs: refs, ...compact(plan) }] };
  }
  if (!Array.isArray(plan.units)) throw new Error("emit plan has no units array");
  const units: Unit[] = plan.units.map((unit: any) => {
    requireIdentity(unit, `emit-plan unit ${JSON.stringify(unit?.scope)}`);
    const angles = Array.isArray(unit.angles) ? unit.angles : [];
    const outputRefs = unit.workOrder?.outputRefs ?? unit.outputRefs;
    if (!Array.isArray(outputRefs) || outputRefs.length !== angles.length) throw new Error(`emit-plan unit ${unit.scope} names no result path for each covered angle`);
    return { scope: unit.scope, angles, outputRefs, ...compact(unit) };
  });
  requireRound(plan.gate, plan.headSha);
  const unknown = (wanted ?? []).filter((scope) => !units.some((unit) => unit.scope === scope));
  if (unknown.length > 0) throw new Error(`unknown --unit scope(s): ${unknown.join(", ")}`);
  return { gate: plan.gate, headSha: plan.headSha, role: "review", target: { repo: plan.repo, pr: plan.pr }, units: wanted === undefined ? units : units.filter((unit) => wanted.includes(unit.scope)) };
}

// A partially written retirement.json (non-atomic writer) counts as not retired on this tick.
function retiredNow(...args: [tmpRoot: string, gate: string, headSha: string, sinceMs: number, scope?: string]) {
  try { return findRetirementAfter(...args) !== null; } catch (error) { if (error instanceof SyntaxError) return false; throw error; }
}

// Only ENOENT means absent; any other stat failure propagates to the error path.
const exists = (file: string) => stat(file).then(() => true, (error) => { if (error?.code === "ENOENT") return false; throw error; });

async function checkUnit(unit: Unit, { role, receiptTmpRoot, tmpRoot, headSha }: { role: Role; receiptTmpRoot: string; tmpRoot: string; headSha: string }) {
  const query = { receiptTmpRoot, role, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity };
  // A review result another execution stamped is no delivery: fan-in refuses it.
  const { receipt, states } = await unitDelivery({ ...query, results: unit.outputRefs.map((resultPath: string) => ({ path: resultPath })) });
  const missingAngles = unit.angles.filter((_, index) => states[index] !== "delivered");
  if (receipt.ok && missingAngles.length === 0) return null;
  const pulledCount = unit.angles.length - missingAngles.length;
  const started = receipt.reason !== "receipt_missing" || await exists(path.join(tmpRoot, `${CHECKPOINT_SENTINEL_PREFIX}${unit.scope}-${headSha}.json`));
  const state = pulledCount > 0 ? "partial" : started ? "running" : "not_started";
  return { scope: unit.scope, executionIdentity: unit.executionIdentity, state, missingAngles };
}

export const ARTIFACT_TIMEOUT_REMEDY = "Full-phase fixer: read the queued notifications first; an interim or not-reported-yet notification is not the join. If the final completion notification is there, run the same command once with --timeout 0; if it returns all_done, act on the published report, otherwise act on the typed exit code or hand-back text the notification carries, and do not repeat the join. Otherwise keep your turn open and run the original command again with its original --timeout, never the last reissue (COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK). After three consecutive timeout outcomes, pause in plain text and name the child by agent id and joinRef.";

export const DEAD_UNIT_REMEDY = "A unit whose agent has sent its final completion notification and whose --timeout 0 run of this same command still lists it in missing is dead: re-dispatch that unit once and wait again: a dead review unit through the dispatchPrompt that `emit-fanout-dispatch.mjs --pending` emits, joined on the re-emitted plan, naming every dead unit in state running or partial (its scope+head sentinel exists) with --retry-crashed <unit> (a not_started unit needs no flag); run that --pending re-dispatch only when no other missing unit is still running, because it mints new identities for every pending unit: while a sibling still runs, keep joining on the current plan and retry after the sibling is done or also dead, naming every dead unit in one run; a dead judge unit is never re-dispatched with its old envelope: re-run `emit-judge-work-order.mjs`, dispatch its new `dispatchPrompt` and join on its new plan; a unit that is dead a second time stops the round with units_stalled and the missing list. The --timeout 0 probe does not count toward the three-consecutive-timeout stop. An interim or not-reported-yet notification is not a final completion notification.";

export const ARTIFACT_STALE_REMEDY = "The artifact predates --after, so it is a leftover. Fixer: check that --after and the artifact path both come from the current emission (the latest emitted plan and its joinRef); if not, re-emit the work order and join the new joinRef; if they do, follow COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK.";

// A capped stale join is pending and runs reissue unchanged, so its remedy carries only the stale-detection checks.
export const ARTIFACT_STALE_PENDING_REMEDY = "The artifact predates --after, so it is a leftover. Fixer: check that --after and the artifact path both come from the current emission (the latest emitted plan and its joinRef); if not, re-emit the work order and join the new joinRef.";

// Any hand-back type, with no writer obligation on the child: the artifact parses as JSON and carries its terminal field
// (`outcome`, or `headSha` on a full-phase fixer handoff, written last), or, with no terminal field, stays byte-identical for ARTIFACT_STABLE_MS.
// A missing, empty or non-JSON file is pending (a partial write reads as not done on this tick); any other read failure propagates.
// A file strictly older than the dispatch reference (`afterMs`) is a stale leftover and is pending.
async function artifactReady(file: string, seen: Seen, at: number, after: string) {
  let raw;
  let parsed;
  seen.stale = false;
  try {
    // Re-stat --after each tick: a new emission replaces the plan, so a cached mtime would go stale.
    const afterInfo = await stat(after);
    const afterMs = afterInfo.mtimeMs;
    const info = await stat(file);
    if (info.dev === afterInfo.dev && info.ino === afterInfo.ino) throw new Error(`--artifact ${file} and --after ${after} are the same file (symlink or hard link); pass the artifact the child writes and the emitted plan separately`);
    if (info.mtimeMs < afterMs) { seen.raw = undefined; seen.stale = true; return false; }
    raw = await readFile(file, "utf8"); parsed = JSON.parse(raw);
  } catch (error: any) { if (error?.code === "ENOENT" || error instanceof SyntaxError) { seen.raw = undefined; return false; } throw error; }
  if (typeof parsed?.outcome === "string" && parsed.outcome !== "") return true;
  if (typeof parsed?.headSha === "string" && parsed.headSha !== "") return true;
  if (seen.raw !== raw) { seen.raw = raw; seen.since = at; return false; }
  // `since` is set with `raw`, which equals the read text here.
  return at - seen.since! >= ARTIFACT_STABLE_MS;
}

async function waitForArtifact({ artifact, after, timeoutMs, now, delay }: { artifact: string; after: string; timeoutMs: number; now: () => number; delay: (ms: number) => Promise<unknown> }) {
  const afterInfo = await stat(after).catch(() => { throw new Error(`--after ${after} does not exist; pass a file written before the dispatch (the emitted fixer plan)`); });
  if (!afterInfo.isFile()) throw new Error(`--after ${after} is not a regular file; pass a file written before the dispatch (the emitted fixer plan)`);
  const started = now();
  const seen: Seen = {};
  for (;;) {
    const elapsedMs = now() - started;
    if (await artifactReady(artifact, seen, now(), after)) return { ok: true, outcome: "all_done", artifact, elapsedMs };
    const remaining = timeoutMs - elapsedMs;
    if (remaining <= 0) return { ok: true, outcome: "timeout", artifact, elapsedMs, ...(seen.stale ? { stale: true } : {}), remedy: seen.stale ? ARTIFACT_STALE_REMEDY : ARTIFACT_TIMEOUT_REMEDY };
    await delay(Math.min(RECHECK_INTERVAL_MS, remaining));
  }
}

export async function waitForUnits({ artifact, after, emitPlan, judgePlan, units: wanted, tmpRoot, timeoutMs = DEFAULT_TIMEOUT_MS, receiptTmpRoot, now = Date.now, delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)), env = process.env, cwd = process.cwd(), ensureOwnership = ensureAsyncRunnerOwnership }: WaitOptions) {
  // The parser requires --after with --artifact.
  if (artifact !== undefined) return waitForArtifact({ artifact, after: after!, timeoutMs, now, delay });
  // Without --artifact the parser requires one plan flag, and it sets tmpRoot for that plan.
  const planPath = (emitPlan ?? judgePlan)!;
  const planStat = await stat(planPath).catch(() => { throw new Error(`plan ${planPath} does not exist`); });
  const { gate, headSha, role, target, units } = selectUnits({ plan: await readPlan(planPath), judge: judgePlan !== undefined, wanted });
  const worktreeRoot = path.dirname(path.resolve(tmpRoot!));
  const receipts = receiptTmpRoot ?? resolveGateArtifactTmpRoot(worktreeRoot);
  const started = now();
  // Refresh the PR runner claim like probe-ci-status, so a long join never ages it past the stale window.
  // No-op without a resolvable run id or a plan target; a failure never affects the wait.
  let lastHeartbeat = started;
  const heartbeat = async () => {
    // The standalone review route is ownership-exempt and has no teardown, so it never refreshes a claim.
    if (gate === "review" || !target?.repo || !target?.pr || now() - lastHeartbeat < WATCH_HEARTBEAT_MS) return;
    lastHeartbeat = now();
    try { await ensureOwnership({ repo: target.repo, pr: target.pr, env, cwd, claimIfMissing: false, requireExisting: false }); } catch { /* best-effort */ }
  };
  // A whole-round record retires the round; a scoped (body-only rerun) record retires only the units it names. The judge matches any scoped record, as the judge pull and judge-pass do.
  const roundRetired = () => retiredNow(tmpRoot!, gate, headSha, planStat.mtimeMs) || units.some((unit) => retiredNow(tmpRoot!, gate, headSha, planStat.mtimeMs, role === "judge" ? ANY_SCOPE : unit.scope));
  for (;;) {
    const result = (outcome: string, missing: unknown[] = [], done: string[] = []) => ({ ok: true, outcome, gate, headSha, unitCount: units.length, done, missing, elapsedMs: now() - started });
    if (!await exists(planPath) || roundRetired()) return result("round_retired");
    const checks = await Promise.all(units.map((unit) => checkUnit(unit, { role, receiptTmpRoot: receipts, tmpRoot: tmpRoot!, headSha })));
    // A round retired while the checks were in flight must not advance on their stale result.
    if (!await exists(planPath) || roundRetired()) return result("round_retired");
    const missing = checks.filter(Boolean);
    const done = units.filter((_, index) => checks[index] === null).map((unit) => unit.scope);
    if (missing.length === 0) return result("all_done", [], done);
    const remaining = timeoutMs - (now() - started);
    if (remaining <= 0) return { ...result("timeout", missing, done), remedy: DEAD_UNIT_REMEDY };
    await heartbeat();
    await delay(Math.min(RECHECK_INTERVAL_MS, remaining));
  }
}

// The reissue runs from the repository root, so path flags resolve against this call's cwd first.
const PATH_FLAGS = ["--emit-plan", "--judge-plan", "--tmp-root", "--artifact", "--after"];
function absolutePathArgs(argv: string[]) {
  return argv.map((token, i) => {
    if (PATH_FLAGS.includes(argv[i - 1])) return path.resolve(token);
    const flag = PATH_FLAGS.find((name) => token.startsWith(`${name}=`));
    return flag ? `${flag}=${path.resolve(token.slice(flag.length + 1))}` : token;
  });
}

export async function main(argv = process.argv.slice(2), { wait = waitForUnits } = {}) {
  let result: { ok: boolean; outcome?: string; remedy?: string; [key: string]: unknown };
  let options;
  try {
    options = parseWaitArgs(argv);
    if (options.help) { process.stdout.write(`${USAGE}\n${JQ_OUTPUT_USAGE}\n`); return; }
    // Every non-help parse result carries timeoutMs.
    const { timeoutMs, remainingMs } = capWait(options.timeoutMs!);
    result = await wait({ ...options, timeoutMs });
    if (result.outcome === "timeout" && remainingMs > 0) {
      const { remedy, ...rest } = result;
      result = { ...rest, ...(remedy && remedy !== ARTIFACT_TIMEOUT_REMEDY ? { remedy: remedy === ARTIFACT_STALE_REMEDY ? ARTIFACT_STALE_PENDING_REMEDY : remedy } : {}), ...pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv: absolutePathArgs(argv) }) };
    }
  } catch (error: any) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error), ...(typeof error?.recovery === "string" ? { recovery: error.recovery } : {}) };
  }
  const emitted = emitResult(result, { jq: options?.jq, fields: options?.fields, silent: options?.silent, ok: true });
  process.exitCode = emitted === 2 ? 1 : result.ok ? EXIT[result.outcome as keyof typeof EXIT] : 1; // every ok result has one of the EXIT outcomes
}

if (isDirectCliRun(import.meta.url)) await main();
