#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { EMITTED_WORKER_ROLES, verifyExecutionReceipts } from "../github/_work-order-protocol.mjs";
import { emitResult, JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE } from "../lib/jq-output.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts } from "./_repo-root-resolver.mjs";
import "./emit-worker-work-order.mjs";

const USAGE = `Usage: verify-worker-handback.mjs --role <${EMITTED_WORKER_ROLES.join("|")}> <executionIdentity>\n\n${JQ_OUTPUT_USAGE}`;

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr } = {}) {
  let values = {};
  let result;
  try {
    const parsed = parseArgs({
      args: argv, allowPositionals: true, options: { role: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    });
    ({ values } = parsed);
    const [execution, ...extra] = parsed.positionals;
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (!EMITTED_WORKER_ROLES.includes(values.role) || !execution || extra.length) throw new Error(USAGE);
    result = await verifyExecutionReceipts({
      role: values.role, execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")),
      receiptTmpRoot: resolveGateArtifactTmpRoot(cwd),
    });
  } catch (error) {
    result = { ok: false, reason: error.refusal ?? "worker_handback_failed", error: error.message, recovery: error.recovery };
  }
  const status = emitResult(result, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  return status === 0 && !result.ok ? 1 : status;
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
