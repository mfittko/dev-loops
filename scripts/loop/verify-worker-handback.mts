#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { isDirectCliRun } from "../_core-helpers.mts";
import { EMITTED_WORKER_ROLES, verifyExecutionReceipts, type ReceiptCheck } from "../github/_work-order-protocol.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts } from "./_repo-root-resolver.mts";
import "../github/_worker-work-order.mts"; // registers the worker role adapters

const USAGE = `Usage: verify-worker-handback.mjs --role <${EMITTED_WORKER_ROLES.join("|")}> <executionIdentity>\n\n${JQ_OUTPUT_USAGE}`;

interface Options extends OutputOptions {
  role?: string;
  positionals: string[];
  error?: unknown;
}

type Result = ReceiptCheck & { error?: string };

// A parser error returns as a value, so that the operation prints it in the result shape.
function parseCliArgs(argv: string[]): Options {
  try {
    const { values, positionals } = parseArgs({
      args: argv, allowPositionals: true, options: { role: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    });
    return { ...values, positionals };
  } catch (error) {
    return { positionals: [], error };
  }
}

async function verifyHandback({ role, positionals, error: parseError }: Options, { cwd = process.cwd() }: CommandContext): Promise<Result> {
  try {
    if (parseError) throw parseError;
    const [execution, ...extra] = positionals;
    // cast (`role!`): no list holds a missing role.
    if (!EMITTED_WORKER_ROLES.includes(role!) || !execution || extra.length) throw new Error(USAGE);
    return await verifyExecutionReceipts({
      // cast: the check above refuses a missing role.
      role: role!, execution, cwd, tmpRoots: resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp")),
      receiptTmpRoot: resolveGateArtifactTmpRoot(cwd),
    });
  } catch (error: any) {
    return { ok: false, reason: error.refusal ?? "worker_handback_failed", error: error.message, recovery: error.recovery };
  }
}

const SHELL: CommandShell<Options, Result> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: verifyHandback,
  strictPaths: false,
  exitCode: (result, _options, code) => (code === 0 && !result.ok ? 1 : code),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
