#!/usr/bin/env node
/**
 * check-adr-tripwire: the command of the ADR tripwire. The triggers and their satisfaction are in `_adr-tripwire.mts`.
 */
import { readFileSync } from "node:fs";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { evaluateAdrTripwire, type computeAdrTripwire } from "./_adr-tripwire.mts";

const USAGE = `Usage: check-adr-tripwire.mjs --base <ref> [--head <ref>] [--pr-body-file <path>]

Fail-closed ADR tripwire for decision-shaped PRs (issue #1867): a diff
touching a decision-shaped surface must also add or update a
docs/decisions/NNNN-*.md record. The surfaces are
extension-defaults.yaml (except angle prompt, developer-checklist and comments;
invalid YAML trips the check), a rule-modality
(MUST/SHOULD/MAY) reversal on an existing <!-- rule: ID -->, a changed
devloops config source (.devloops family or .pi/dev-loop/defaults{,.yaml,.yml,.json}) whose
GATE-EXEC-PROPORTIONALITY field differs (localImplementation.lightMode.maxFiles/
maxLines/riskPaths, gates.fanout.sizeTiers), a changed
standingAuthorizations block, a changed path (old or new side) that matches a glob
in decisions.triggerPaths of the head .devloops family file (adr-trigger-path;
.pi/dev-loop/defaults.* is not read), and a glob removed from that list
(adr-trigger-paths-removed). Instead of the record, the PR body may carry the
one-line waiver marker 'adr-tripwire:allow <reason>' (not for
standingAuthorizations). Emits pass | block.

Required:
  --base <ref>          Git ref to diff against (git diff <ref>...<head>)

Optional:
  --head <ref>          Git ref for the PR head (default: HEAD)
  --pr-body-file <path> File holding the PR body (waiver surface); default:
                        no body — a waiver can then never be honored

A standingAuthorizations change is satisfied only by a docs/decisions record; a
leftover standing-authorization line never waives.

Exit codes:
   0  pass (no trigger, or trigger satisfied by an ADR / valid waiver)
   1  block — a decision-shaped surface was touched without an ADR or waiver
   2  argument/usage error

Output (stdout, JSON):
  {
    "ok": true|false,          // false on a block — the CLI exits 1 on a block,
                               // 0 on pass, 2 on a usage error (fail-closed)
    "outcome": "pass"|"block",
    "satisfiedBy": "adr"|"waiver"|null,
    "triggers": [{ "type": "gate-config"|"rule-modality-reversal"|"unresolvable-rule-scan"|"devloops-proportionality"|"standing-authorizations-change"|"unresolvable-devloops-scan"|"adr-trigger-path"|"adr-trigger-paths-removed", "path": "...", ... }],
    "adrFiles": ["docs/decisions/0052-..."],
    "waiver": { "requested": false, "valid": false, "reason": null },
                               // a leftover standing-authorization line sets
                               // "standing": true and is never valid
    "reasons": []
  }

${JQ_OUTPUT_USAGE}`;

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" }, "pr-body-file": { type: "string" } };

interface Options extends OutputOptions {
  base?: string;
  head?: string;
  prBodyFile?: string;
}

interface Seams {
  repoRoot?: string;
}

type Payload = ReturnType<typeof computeAdrTripwire> & { error?: string };

export function parseCheckAdrTripwireCliArgs(argv: readonly string[]) {
  const parseError = buildParseError(USAGE);
  const options: Options = { base: undefined, head: "HEAD", prBodyFile: undefined, help: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (!options.help && !options.base) throw parseError("check-adr-tripwire requires --base <ref>");
  return options;
}

async function operate({ base, head, prBodyFile }: Options, { env, repoRoot = process.cwd() }: CommandContext & Seams) {
  const prBody = prBodyFile ? readFileSync(prBodyFile, "utf8") : "";
  const result = await evaluateAdrTripwire({ base, head, prBody, repoRoot, env });
  const payload: Payload = { ...result, ok: result.outcome === "pass" };
  if (result.outcome !== "pass") payload.error = "adr_tripwire_block";
  return payload;
}

// Exit 2 for usage errors and unexpected throws alike; a block is a result and exits 1.
const SHELL: CommandShell<Options, Payload, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCheckAdrTripwireCliArgs,
  operate,
  argumentExit: 2,
  errorExit: () => 2,
  formatError: (error) => formatCliError(error, { usage: USAGE }),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
