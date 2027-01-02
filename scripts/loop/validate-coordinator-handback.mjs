#!/usr/bin/env node
// Validates a coordinator hand-back packet before SubagentHandback (COORDINATOR-ROUND-BOUNDARY-HANDBACK, issue 3069).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { keepSameRepoClosingRefs, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { assertGithubWriteStubbedInTestMode } from "@dev-loops/core/github/test-mode-write-guard";
import { LOGICAL_COLUMN, loadBoardConfig, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { runChild as liveRunChild } from "../_cli-primitives.mjs";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { WorkOrderRefusal, verifyExecutionReceipts } from "../github/_work-order-protocol.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { OPERATOR_QUESTION_SCOPES, ROUTINE_BOUNDARY_CAP, validateCoordinatorHandback } from "./_coordinator-handback.mjs";
// The import also registers the coordinator role adapter that names the work order's target.
import { recordCoordinatorHandback } from "./emit-coordinator-work-order.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";

const USAGE = `Usage: validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>
The hand-back is accepted only with both matching receipts of the coordinator work order (ADR 2482, ADR 0274): the context receipt and the role template receipt of --execution, the identity the coordinator pulled. A missing receipt refuses with its name (receipt_missing, template_receipt_missing, template_receipt_mismatch, template_not_pinned) and a recovery that names the pull or the re-emission; a missing --execution refuses an otherwise accepted packet as execution_required (a routine packet below the default cap of 3 stays routine_boundary). A work order that targets a pull request refuses a packet that names another pull request (execution_target_mismatch).
Reads the hand-back packet JSON ({pr, head, nextAction, workerRunning[, verdictRefusal: {reason: "ci_red", actListPath}]}) and prints the result.
A verdictRefusal needs nextAction "fix_ci_failure".
A pre-PR decision stop omits both pr and head and sets a non-empty status other than gate_round_end, fix_pass_end and gate_verdict_posted.
Optional: status, and routineBoundaries (the gate-round and fix-pass ends this run already crossed; missing counts as 0). A round-boundary packet (status gate_round_end, fix_pass_end, gate_verdict_posted or none) with a routine nextAction refuses as routine_boundary below the cap: supervised.routineBoundaryCap of the work order, else 3 routine boundaries; while no order is verified, the refusal names the cap in those words.
Optional: openQuestions, an array of {question, scope} where scope is one of ${OPERATOR_QUESTION_SCOPES.join(", ")}. A value that is not such an array, an empty question or an unlisted scope refuses as question_not_operator_scope; the coordinator answers any other question itself.
Stdout: {ok:true}, {ok:false, refusal, message[, missing][, recovery on missing_fields, verdict_refusal_route, question_not_operator_scope, routine_boundary, execution_required, execution_target_mismatch and the receipt refusals]}, or {ok:false, error} for a usage error or unreadable packet.
Exit codes: 0 valid, 1 refused, unreadable packet or usage error, 2 invalid --jq/--fields filter.
Every accepted packet writes one stderr line: \`handback: accepted nextAction=<nextAction> packet=<path>\`.
Every accepted packet is also recorded for \`loop board\` and the coordinator emitter (which reads its pr to join an issue and its pull request) as board-handback.json beside the current.json of its work order, unless that record is of a later emission; no gate, merge or claim reads it, and a failed write changes neither stdout nor the exit code.
Board: with queue.statusColumns.on_hold set in .devloops and a board configured, an accepted packet with nextAction await_final_human_approval or report_blocked, or with a non-empty openQuestions, moves the work-order target item from In Progress to that column (a PR target: its closing issue, else the PR). A card in another column stays. The move has a 20 s budget. A failed move writes one stderr line \`handback: board move of item <n> to "<column>" failed: <reason>\` and never changes stdout or the exit code.

${JQ_OUTPUT_USAGE}`;

const PARK_NEXT_ACTIONS = ["await_final_human_approval", "report_blocked"];
const BOARD_BUDGET_MS = 20000;

/** Best-effort move of the target item from In Progress to the configured On hold column. Writes at most one failure line and never throws. */
async function parkOnHold({ target, cwd, env, runChild, budgetMs, stderr }) {
  let item = target?.issue ?? target?.pr;
  if (item == null) return;
  let column;
  let timer;
  let failure;
  try {
    const root = resolveRepoRoot(cwd);
    const { columnNames, error } = loadStateColumnMap(root);
    if (error) {
      // An unreadable config hides the configured name, so the line names the default.
      column = "On hold";
      throw new Error(`config read/parse error: ${error}`);
    }
    column = columnNames.on_hold;
    if (!column || !loadBoardConfig(root).enabled) return;
    assertGithubWriteStubbedInTestMode(runChild, "handback board move", { env });
    // One deadline for the whole move: every gh child gets the time left, none starts after it.
    const deadline = Date.now() + budgetMs;
    const run = (command, args, childEnv, stdinText, opts) => {
      if (Date.now() >= deadline) throw new Error(`board deadline of ${budgetMs} ms passed`);
      // remainingMs also bounds the gh throttle slot wait and the backoff sleep.
      return (runChild ?? liveRunChild)(command, args, childEnv, stdinText, { ...opts, remainingMs: () => deadline - Date.now() });
    };
    const move = async () => {
      const { repo } = target;
      if (target.issue == null) {
        const view = await run("gh", ["pr", "view", String(target.pr), "--repo", repo, "--json", "closingIssuesReferences,body"], env);
        if (view.code !== 0) throw new Error(view.stderr?.trim() || `gh exit code ${view.code}`);
        item = selectPrClosingIssue(keepSameRepoClosingRefs(JSON.parse(view.stdout), repo)) ?? target.pr;
      }
      // expectedColumn: only a card that sits in In Progress is parked.
      const moved = await syncBoardStatus(repo, root, item, column, env, { runChild: run, log: () => {}, expectedColumn: columnNames[LOGICAL_COLUMN.IN_PROGRESS] });
      return moved.skipped ? moved.reason : null;
    };
    const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(`no answer within ${budgetMs} ms`), budgetMs); });
    failure = await Promise.race([move(), expired]);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
  }
  if (failure) stderr.write(`handback: board move of item ${item} to "${column}" failed: ${failure.replace(/\s+/gu, " ")}\n`);
}

/** Both receipts of the coordinator execution (the shared acceptance of the protocol), as a `{ ok }` or `{ ok: false, reason, recovery }` result. */
async function verifyCoordinatorReceipts(execution, cwd = process.cwd()) {
  try {
    const check = await verifyExecutionReceipts({ execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")), receiptTmpRoot: resolveGateArtifactTmpRoot(cwd), role: "coordinator" });
    return check.ok ? { ok: true, target: check.target, supervised: check.supervised } : check;
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    return { ok: false, reason: err.refusal, recovery: err.recovery ?? err.message };
  }
}

export async function runCli({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, verifyReceipts = verifyCoordinatorReceipts, cwd = process.cwd(), env = process.env, runChild, boardBudgetMs = BOARD_BUDGET_MS, recordIo } = {}) {
  let result;
  let values = {};
  let accepted = null;
  try {
    ({ values } = parseArgs({ args: argv, options: { packet: { type: "string" }, execution: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS } }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    // A refused output filter exits before any read or board move.
    const refused = preflightJqFilter(values.jq, { stderr }) ?? preflightFieldsSpec(values.fields, { jq: values.jq, silent: values.silent, stderr });
    if (refused !== undefined) return refused;
    if (!values.packet) {
      stderr.write(`${USAGE}\n`);
      result = { ok: false, error: "--packet is required" };
    } else {
      const packet = JSON.parse(await readFile(values.packet, "utf8"));
      result = validateCoordinatorHandback(packet);
      // The cap lives in the verified order, so a routine_boundary result is decided again once the receipts match.
      const routine = result.refusal === "routine_boundary";
      // A count of 0 is below every cap, so only then do failed receipts keep routine_boundary.
      const capUnknown = routine && validateCoordinatorHandback(packet, 1).ok;
      // Until an order is verified, the text names no number as its cap.
      if (routine) result = validateCoordinatorHandback(packet, ROUTINE_BOUNDARY_CAP, `supervised.routineBoundaryCap of the work order, else ${ROUTINE_BOUNDARY_CAP}`);
      // A run that no work order started continues to the default cap, so only an accepted packet needs the receipts.
      if (routine && !values.execution) result.recovery = `If your dispatch names a coordinator work order pull, run this check again with --execution <executionIdentity> and follow that result. A run whose dispatch named none continues until ${ROUTINE_BOUNDARY_CAP} routine boundaries. ${result.recovery}`;
      if (result.ok && !values.execution) {
        result = { ok: false, refusal: "execution_required", message: "the hand-back is accepted only with the coordinator's pull receipts, and no --execution names them", recovery: "if your dispatch names a coordinator work order pull, run that pull if you skipped it, then run `dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>` again, with that identity. If no work order pull started this run (your dispatch named none), release your runner claim under RUNNER-HANDOFF-TEARDOWN and hand back the packet with this refusal JSON under COORDINATOR-ROUND-BOUNDARY-HANDBACK; do not emit or pull a work order for this run yourself" };
      } else if ((result.ok || routine) && values.execution) {
        const check = await verifyReceipts(values.execution);
        if (check.ok) result = validateCoordinatorHandback(packet, check.supervised?.routineBoundaryCap);
        else if (result.ok || capUnknown) result = { ok: false, refusal: check.reason, message: `the coordinator execution ${values.execution} has no matching pull receipts (${check.reason})`, recovery: check.recovery };
        // A work order that targets a pull request accepts only the hand-back of that pull request. An issue target has no pull request to compare: its unit opens one.
        if (result.ok && check.target?.pr != null && packet.pr != null && check.target.pr !== packet.pr) {
          result = { ok: false, refusal: "execution_target_mismatch", message: `the coordinator execution ${values.execution} targets pull request ${check.target.pr}, but the packet names pull request ${packet.pr}`, recovery: `write the packet of the unit that ran ${values.execution}, or run \`dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>\` with the identity of the coordinator work order that targeted pull request ${packet.pr}` };
        }
        if (result.ok) accepted = { packet, target: check.target };
      }
    }
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const code = emitResult(result, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  if (accepted) {
    const { packet, target } = accepted;
    stderr.write(`handback: accepted nextAction=${packet.nextAction.replace(/\s+/gu, " ")} packet=${values.packet.replace(/[\r\n]+/gu, " ")}\n`);
    try {
      await recordCoordinatorHandback({ execution: values.execution, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")), packet, recordIo });
    } catch { /* display only */ }
    if (PARK_NEXT_ACTIONS.includes(packet.nextAction) || packet.openQuestions?.length > 0) {
      await parkOnHold({ target, cwd, env, runChild, budgetMs: boardBudgetMs, stderr });
    }
  }
  // A refused packet never exits 0, whatever the output flags select.
  return code === 0 && result.ok === false ? 1 : code;
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
