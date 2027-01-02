#!/usr/bin/env node
// Validates a coordinator hand-back packet before SubagentHandback (COORDINATOR-ROUND-BOUNDARY-HANDBACK, issue 3069).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { gateActionsWith } from "@dev-loops/core/loop/gate-actions";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { requireDevloopsSettings } from "@dev-loops/core/projects/resolve-project";
import { runChild as liveRunChild } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { WorkOrderRefusal, verifyExecutionReceipts } from "../github/_work-order-protocol.mts";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mts";
import { OPERATOR_QUESTION_SCOPES, ROUTINE_BOUNDARY_CAP, validateCoordinatorHandback } from "./_coordinator-handback.mts";
// The import also registers the coordinator role adapter that names the work order's target.
import { recordCoordinatorHandback } from "./emit-coordinator-work-order.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage: validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>
The hand-back is accepted only with both matching receipts of the coordinator work order (ADR 2482, ADR 0274): the context receipt and the role template receipt of --execution, the identity the coordinator pulled. A missing receipt refuses with its name (receipt_missing, template_receipt_missing, template_receipt_mismatch, template_not_pinned) and a recovery that names the pull or the re-emission; a missing --execution refuses an otherwise accepted packet as execution_required (a routine packet below the default cap of 3 stays routine_boundary). A work order that targets a pull request refuses a packet that names another pull request (execution_target_mismatch).
Reads the hand-back packet JSON ({pr, head, nextAction, workerRunning[, verdictRefusal: {reason: "ci_red", actListPath}]}) and prints the result.
A verdictRefusal needs nextAction "fix_ci_failure".
A pre-PR decision stop omits both pr and head and sets a non-empty status other than gate_round_end, fix_pass_end and gate_verdict_posted.
Optional: status, and routineBoundaries (the gate-round and fix-pass ends this run already crossed; missing counts as 0). A round-boundary packet (status gate_round_end, fix_pass_end, gate_verdict_posted or none) with a routine nextAction refuses as routine_boundary below the cap: supervised.routineBoundaryCap of the work order, else 3 routine boundaries; while no order is verified, the refusal names the cap in those words.
Optional: openQuestions, an array of {question, scope} where scope is one of ${OPERATOR_QUESTION_SCOPES.join(", ")}. A value that is not such an array, an empty question or an unlisted scope refuses as question_not_operator_scope; the coordinator answers any other question itself.
Stdout: {ok:true}, {ok:false, refusal, message[, missing][, recovery on missing_fields, verdict_refusal_route, question_not_operator_scope, routine_boundary, execution_required, execution_target_mismatch and the receipt refusals]}, or {ok:false, error[, recovery on an unknown option or argument]} for a usage error or unreadable packet.
Exit codes: 0 valid, 1 refused, unreadable packet or usage error, 2 invalid --jq/--fields filter.
Every accepted packet writes one stderr line: \`handback: accepted nextAction=<nextAction> packet=<path>\`.
Every accepted packet is also recorded for \`loop board\` and the coordinator emitter (which reads its pr to join an issue and its pull request) as board-handback.json beside the current.json of its work order, unless that record is of a later emission; no gate, merge or claim reads it, and a failed write changes neither stdout nor the exit code.
Board: with queue.statusColumns.on_hold set in .devloops and a board configured, an accepted packet with nextAction await_final_human_approval or report_blocked, or with a non-empty openQuestions, moves the work-order target item from In Progress to that column (a PR target: its closing issue, else the PR). A card in another column stays. The move has a 20 s budget. A failed move writes one stderr line \`handback: board move of item <n> to "<column>" failed: <reason>\` and never changes stdout or the exit code.

${JQ_OUTPUT_USAGE}`;

const BOARD_BUDGET_MS = 20000;

interface Target {
  repo: string;
  issue?: number | null;
  pr?: number | null;
}

interface Park {
  target: Target;
  cwd: string;
  env: NodeJS.ProcessEnv;
  runChild?: typeof liveRunChild;
  budgetMs: number;
  stderr: { write(text: string): unknown };
}

/** Best-effort move of the target item from In Progress to the configured On hold column. Writes at most one failure line and never throws. */
async function parkOnHold({ target, cwd, env, runChild, budgetMs, stderr }: Park) {
  const first = target?.issue ?? target?.pr;
  if (first == null) return;
  let item: number = first;
  let column: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failure: string | null | undefined;
  try {
    const root = resolveRepoRoot(cwd);
    // A refused settings file hides the configured name, so the failure line names the default.
    column = "On hold";
    await requireDevloopsSettings(root);
    const { columnNames } = loadStateColumnMap(root);
    column = columnNames.on_hold;
    if (!column || !loadBoardConfig(root).enabled) return;
    assertGithubWriteStubbedInTestMode(runChild, "handback board move", { env });
    // One deadline for the whole move: every gh child gets the time left, none starts after it.
    const deadline = Date.now() + budgetMs;
    // The same deadline for the board requests, which run without a child.
    const signal = AbortSignal.timeout(budgetMs);
    const run: typeof liveRunChild = (command, args, childEnv, stdinText, opts) => {
      if (Date.now() >= deadline) throw new Error(`board deadline of ${budgetMs} ms passed`);
      // remainingMs also bounds the gh throttle slot wait and the backoff sleep.
      return (runChild ?? liveRunChild)(command, args, childEnv, stdinText, { ...opts, remainingMs: () => deadline - Date.now() });
    };
    const move = async () => {
      // cast: a park target names its repo.
      const repo = target.repo as string;
      if (target.issue == null) {
        const view = await run("gh", ["pr", "view", String(target.pr), "--repo", repo, "--json", "closingIssuesReferences,body"], env);
        if (view.code !== 0) throw new Error(view.stderr?.trim() || `gh exit code ${view.code}`);
        // cast: the item was set from this target above, so its PR is a number here.
        item = (selectPrClosingIssue(keepSameRepoClosingRefs(JSON.parse(view.stdout), repo)) ?? target.pr) as number;
      }
      // expectedColumn: only a card that sits in In Progress is parked.
      // cast: the column was set before the move started.
      const moved = await syncBoardStatus(repo, root, item, column as string, env, { runChild: run, log: () => {}, cwd: root, expectedColumn: columnNames[LOGICAL_COLUMN.IN_PROGRESS], signal });
      return moved.skipped ? moved.reason : null;
    };
    const expired = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`no answer within ${budgetMs} ms`), budgetMs); });
    failure = await Promise.race([move(), expired]);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
  }
  if (failure) stderr.write(`handback: board move of item ${item} to "${column}" failed: ${failure.replace(/\s+/gu, " ")}\n`);
}

/** Both receipts of the coordinator execution (the shared acceptance of the protocol), as a `{ ok }` or `{ ok: false, reason, recovery }` result. */
async function verifyCoordinatorReceipts(execution: string, cwd = process.cwd()) {
  try {
    const check = await verifyExecutionReceipts({ execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")), receiptTmpRoot: resolveGateArtifactTmpRoot(cwd), role: "coordinator" });
    return check.ok ? { ok: true, target: check.target, supervised: check.supervised } : check;
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    return { ok: false, reason: err.refusal, recovery: err.recovery ?? err.message };
  }
}

interface Options extends OutputOptions {
  packet?: string;
  execution?: string;
  refused?: { ok: boolean; error: string; recovery?: string };
}

interface Seams {
  verifyReceipts?: typeof verifyCoordinatorReceipts;
  cwd?: string;
  runChild?: typeof liveRunChild;
  boardBudgetMs?: number;
  recordIo?: Parameters<typeof recordCoordinatorHandback>[0]["recordIo"];
  accepted?: { packet: any; path: string; target: any; execution: string };
}

function parseCliArgs(argv: string[]): Options {
  try {
    return parseArgs({ args: argv, options: { packet: { type: "string" }, execution: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS } }).values;
  } catch (error) {
    // A usage error is a result on stdout with exit code 1, so it passes to the operation.
    try {
      rethrowParseArgsError(error, { help: true });
    } catch (refusal) {
      const { message, recovery } = refusal as Error & { recovery?: string };
      return { refused: { ok: false, error: message, recovery } };
    }
  }
}

async function operate(options: Options, context: CommandContext & Seams) {
  const { stderr, verifyReceipts = verifyCoordinatorReceipts } = context;
  if (options.refused) return options.refused;
  try {
    if (!options.packet) {
      stderr.write(`${USAGE}\n`);
      return { ok: false, error: "--packet is required" };
    }
    const packet = JSON.parse(await readFile(options.packet, "utf8"));
    let result: ReturnType<typeof validateCoordinatorHandback> & { recovery?: string } = validateCoordinatorHandback(packet);
    // The cap lives in the verified order, so a routine_boundary result is decided again once the receipts match.
    const routine = !result.ok && result.refusal === "routine_boundary";
    // A count of 0 is below every cap, so only then do failed receipts keep routine_boundary.
    const capUnknown = routine && validateCoordinatorHandback(packet, 1).ok;
    // Until an order is verified, the text names no number as its cap.
    if (routine) result = validateCoordinatorHandback(packet, ROUTINE_BOUNDARY_CAP, `supervised.routineBoundaryCap of the work order, else ${ROUTINE_BOUNDARY_CAP}`);
    const { execution } = options;
    // A run that no work order started continues to the default cap, so only an accepted packet needs the receipts.
    if (routine && !execution) result.recovery = `If your dispatch names a coordinator work order pull, run this check again with --execution <executionIdentity> and follow that result. A run whose dispatch named none continues until ${ROUTINE_BOUNDARY_CAP} routine boundaries. ${result.recovery}`;
    if (result.ok && !execution) {
      return { ok: false, refusal: "execution_required", message: "the hand-back is accepted only with the coordinator's pull receipts, and no --execution names them", recovery: "if your dispatch names a coordinator work order pull, run that pull if you skipped it, then run `dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>` again, with that identity. If no work order pull started this run (your dispatch named none), release your runner claim under RUNNER-HANDOFF-TEARDOWN and hand back the packet with this refusal JSON under COORDINATOR-ROUND-BOUNDARY-HANDBACK; do not emit or pull a work order for this run yourself" };
    }
    if (!execution || !(result.ok || routine)) return result;
    const check = await verifyReceipts(execution, context.cwd);
    if (check.ok) result = validateCoordinatorHandback(packet, check.supervised?.routineBoundaryCap);
    else if (result.ok || capUnknown) result = { ok: false, refusal: check.reason!, message:`the coordinator execution ${execution} has no matching pull receipts (${check.reason})`, recovery: check.recovery! };
    if (!result.ok) return result;
    // A work order that targets a pull request accepts only the hand-back of that pull request. An issue target has no pull request to compare: its unit opens one.
    if (check.target?.pr != null && packet.pr != null && check.target.pr !== packet.pr) {
      return { ok: false, refusal: "execution_target_mismatch", message: `the coordinator execution ${execution} targets pull request ${check.target.pr}, but the packet names pull request ${packet.pr}`, recovery: `write the packet of the unit that ran ${execution}, or run \`dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>\` with the identity of the coordinator work order that targeted pull request ${packet.pr}` };
    }
    context.accepted = { packet, path: options.packet, target: check.target, execution };
    return result;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function afterOutput({ accepted, stderr, env, cwd = process.cwd(), runChild, boardBudgetMs = BOARD_BUDGET_MS, recordIo }: CommandContext & Seams) {
  if (!accepted) return;
  const { packet, target, execution } = accepted;
  stderr.write(`handback: accepted nextAction=${packet.nextAction.replace(/\s+/gu, " ")} packet=${accepted.path.replace(/[\r\n]+/gu, " ")}\n`);
  try {
    await recordCoordinatorHandback({ execution, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")), packet, recordIo });
  } catch { /* display only */ }
  if (gateActionsWith("park").includes(packet.nextAction) || packet.openQuestions?.length > 0) {
    await parkOnHold({ target, cwd, env, runChild, budgetMs: boardBudgetMs, stderr });
  }
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  // A refused packet never exits 0, whatever the output flags select.
  exitCode: (result, _options, code) => (code === 0 && result.ok === false ? 1 : code),
  strictPaths: false,
  afterOutput,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
