#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { WORKER_CONTEXT_ROLES } from "@dev-loops/core/claude/hook-decisions";
import { isDirectCliRun } from "../_core-helpers.mjs";
import { verifyExecutionReceipts } from "../github/_work-order-protocol.mjs";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts } from "./_repo-root-resolver.mjs";
import "./emit-worker-work-order.mjs";

const USAGE = "Usage: verify-worker-handback.mjs --role <developer|docs|quality> <executionIdentity>";

export async function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), stdout = process.stdout } = {}) {
  let result;
  try {
    const { values, positionals: [execution, ...extra] } = parseArgs({
      args: argv, allowPositionals: true, options: { role: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (!WORKER_CONTEXT_ROLES.includes(values.role) || !execution || extra.length) throw new Error(USAGE);
    result = await verifyExecutionReceipts({
      role: values.role, execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")),
      receiptTmpRoot: resolveGateArtifactTmpRoot(cwd),
    });
  } catch (error) {
    result = { ok: false, reason: error.refusal ?? "worker_handback_failed", error: error.message, recovery: error.recovery };
  }
  stdout.write(`${JSON.stringify(result)}\n`);
  return result.ok ? 0 : 1;
}

if (isDirectCliRun(import.meta.url)) process.exitCode = await runCli();
