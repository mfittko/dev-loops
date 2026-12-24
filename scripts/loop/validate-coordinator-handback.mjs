#!/usr/bin/env node
// Validates a coordinator hand-back packet before SubagentHandback (COORDINATOR-ROUND-BOUNDARY-HANDBACK, issue 3069).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { WorkOrderRefusal, verifyExecutionReceipts } from "../github/_work-order-protocol.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts } from "./_repo-root-resolver.mjs";
import { OPERATOR_QUESTION_SCOPES, validateCoordinatorHandback } from "./_coordinator-handback.mjs";
import "./emit-coordinator-work-order.mjs"; // registers the coordinator role adapter that names the work order's target
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

const USAGE = `Usage: validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>
The hand-back is accepted only with both matching receipts of the coordinator work order (ADR 2482, ADR 0274): the context receipt and the role template receipt of --execution, the identity the coordinator pulled. A missing receipt refuses with its name (receipt_missing, template_receipt_missing, template_receipt_mismatch, template_not_pinned) and a recovery that names the pull or the re-emission; a missing --execution refuses as execution_required. A work order that targets a pull request refuses a packet that names another pull request (execution_target_mismatch).
Reads the hand-back packet JSON ({pr, head, nextAction, workerRunning[, verdictRefusal: {reason: "ci_red", actListPath}]}) and prints the result.
A verdictRefusal needs nextAction "fix_ci_failure".
A pre-PR decision stop omits both pr and head and sets a non-empty status other than gate_round_end, fix_pass_end and gate_verdict_posted.
Optional: status, and routineBoundaries (the gate-round and fix-pass ends this run already crossed; missing counts as 0). A round-boundary packet (status gate_round_end, fix_pass_end, gate_verdict_posted or none) with a routine nextAction refuses as routine_boundary below 3 routine boundaries.
Optional: openQuestions, an array of {question, scope} where scope is one of ${OPERATOR_QUESTION_SCOPES.join(", ")}. A value that is not such an array, an empty question or an unlisted scope refuses as question_not_operator_scope; the coordinator answers any other question itself.
Stdout: {ok:true}, {ok:false, refusal, message[, missing][, recovery on missing_fields, verdict_refusal_route, question_not_operator_scope, routine_boundary, execution_required, execution_target_mismatch and the receipt refusals]}, or {ok:false, error} for a usage error or unreadable packet.
Exit codes: 0 valid, 1 refused, unreadable packet or usage error, 2 invalid --jq/--fields filter.

${JQ_OUTPUT_USAGE}`;

/** Both receipts of the coordinator execution (the shared acceptance of the protocol), as a `{ ok }` or `{ ok: false, reason, recovery }` result. */
async function verifyCoordinatorReceipts(execution, cwd = process.cwd()) {
  try {
    const check = await verifyExecutionReceipts({ execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")), receiptTmpRoot: resolveGateArtifactTmpRoot(cwd), role: "coordinator" });
    return check.ok ? { ok: true, target: check.target } : check;
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    return { ok: false, reason: err.refusal, recovery: err.recovery ?? err.message };
  }
}

export async function runCli({ argv = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr, verifyReceipts = verifyCoordinatorReceipts } = {}) {
  let result;
  let values = {};
  try {
    ({ values } = parseArgs({ args: argv, options: { packet: { type: "string" }, execution: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS } }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (!values.packet) {
      stderr.write(`${USAGE}\n`);
      result = { ok: false, error: "--packet is required" };
    } else {
      const packet = JSON.parse(await readFile(values.packet, "utf8"));
      result = validateCoordinatorHandback(packet);
      if (result.ok && !values.execution) {
        result = { ok: false, refusal: "execution_required", message: "the hand-back is accepted only with the coordinator's pull receipts, and no --execution names them", recovery: "if your dispatch names a coordinator work order pull, run that pull if you skipped it, then run `dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>` again, with that identity. If no work order pull started this run (your dispatch named none), release your runner claim under RUNNER-HANDOFF-TEARDOWN and hand back the packet with this refusal JSON under COORDINATOR-ROUND-BOUNDARY-HANDBACK; do not emit or pull a work order for this run yourself" };
      } else if (result.ok) {
        const check = await verifyReceipts(values.execution);
        if (!check.ok) result = { ok: false, refusal: check.reason, message: `the coordinator execution ${values.execution} has no matching pull receipts (${check.reason})`, recovery: check.recovery };
        // A work order that targets a pull request accepts only the hand-back of that pull request. An issue target has no pull request to compare: its unit opens one.
        else if (check.target?.pr != null && packet.pr != null && check.target.pr !== packet.pr) {
          result = { ok: false, refusal: "execution_target_mismatch", message: `the coordinator execution ${values.execution} targets pull request ${check.target.pr}, but the packet names pull request ${packet.pr}`, recovery: `write the packet of the unit that ran ${values.execution}, or run \`dev-loops-run scripts/loop/validate-coordinator-handback.mjs --packet <path> --execution <executionIdentity>\` with the identity of the coordinator work order that targeted pull request ${packet.pr}` };
        }
      }
    }
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const code = emitResult(result, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  // A refused packet never exits 0, whatever the output flags select.
  return code === 0 && result.ok === false ? 1 : code;
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
