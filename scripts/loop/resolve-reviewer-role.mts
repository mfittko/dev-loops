#!/usr/bin/env node
/**
 * resolve-reviewer-role
 *
 * Sanctioned CLI for a gate reviewer to resolve ONE angle's reviewer role for
 * a named review operation from the fully merged dev-loops config (shipped
 * extension default + the repo's `.pi/dev-loop/defaults` + `.devloops`
 * merge-by-name), returning the persona, its focus prompt, and the
 * authoritative harness-resolved model tier. This is the wrapper that lets a
 * reviewer obey OPS-NO-INLINE-INTERPRETER instead of grepping
 * `packages/core/src/config/extension-defaults.yaml` directly — a raw grep of
 * the shipped defaults misses the config-layer merge, so it yields the wrong
 * persona/model whenever a repo overrides an angle in `.devloops`.
 * The mutually exclusive conductor selector requires explicit --harness codex
 * and returns nullable settings plus omitted-if-null nativeOverrides. Only
 * exit 0 permits dispatch; see skills/docs/main-agent-contract.md.
 * The role selector (--role <name> --harness <codex|claude|pi>) also resolves the Claude or Pi Agent model.
 *
 * Config-only (no git, no GitHub), matching the scripts/loop/ placement of
 * pre-flight-gate / gate-coordination. ALL angle-pool/eligibility logic lives
 * in the ONE shared authority this CLI calls
 * (`resolveOperationReviewerRole`/`resolveOperationAnglePool`,
 * `@dev-loops/core/loop/review-operation`) — this file must never reimplement
 * a membership/union/additive/disabled/spike classifier of its own.
 *
 * The reviewer boundary is exit code plus the optional returned `prompt`:
 * exit 0 means consume `persona`/`model`, use `prompt` when present,
 * otherwise review the authorized angle by name; a nonzero exit means stop.
 * Inside a fan-out unit (defensively re-validating a carried role), emit the
 * blocked result via `emit-reviewer-blocked.mjs`; running standalone, instead
 * report the angle as blocked in the review verdict output (owning rule: the
 * Persona mapping bullet in skills/copilot-pr-followup/SKILL.md). `status` is
 * a DIAGNOSTIC field only — it is never a second reviewer decision branch.
 */
import { parseArgs } from "node:util";

import { ConfigLoadFailedError, configLoadFailure, loadDevLoopConfig } from "@dev-loops/core/config";
import { resolveConductorDispatch, resolveRoleDispatch, resolveRoleModel } from "@dev-loops/core/config/role-routing";
import { REVIEW_OPERATIONS, resolveOperationReviewerRole } from "@dev-loops/core/loop/review-operation";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue } from "../_cli-primitives.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, matchJqOutputToken, runCommandCli, type CommandContext, type CommandIo,type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";

const USAGE = `Usage: resolve-reviewer-role.mjs --gate <${REVIEW_OPERATIONS.join("|")}> --angle <name> [--harness <pi|claude|codex>]
   or: resolve-reviewer-role.mjs --conductor --harness codex
   or: resolve-reviewer-role.mjs --role <name> --harness <codex|claude|pi>

--conductor selects Codex conductor settings and nativeOverrides without startup.
--role selects ordinary role settings: Codex settings, or the Agent model with --harness claude or pi. These selectors are mutually
exclusive with each other and with --gate/--angle. Config errors refuse with exit 1.

Resolve a gate angle's reviewer role for a review operation from the fully
merged config (shipped extension default + the repo's .pi/dev-loop/defaults +
.devloops merge-by-name). Returns the persona, its focus prompt, and the
authoritative harness-resolved model tier, authorized against the operation's
legal candidate angle pool (the same pool dispatch/planning uses — see
@dev-loops/core/loop/review-operation). Use this instead of grepping
extension-defaults.yaml directly — a raw grep misses the .devloops
config-layer merge and yields the wrong persona/model.

Angle mode — required:
  --gate <op>             Review operation: ${REVIEW_OPERATIONS.join(" | ")}
                           (standalone review is only ever selected by
                           --gate review, never inferred from an omitted flag)
  --angle <name>           Gate angle / lens name (e.g. correctness, security)

Angle mode — optional:
  --harness <pi|claude|codex> Harness whose concrete model tier to resolve
                            (default: active CLI harness)

Conductor mode — required:
  --conductor --harness codex
                            Cannot be combined with --gate or --angle.

Role mode — required:
  --role <name> --harness <codex|claude|pi>
                            Claude and Pi print {ok, role, harness, model, configErrors}; model is
                            the Agent model to pass (null on exit 0: pass none; a nonzero exit stops the dispatch).
                            Cannot be combined with --conductor, --gate or --angle.

All modes — optional:
  --help, -h                Show this help

Angle output (stdout, JSON):
  {
    "ok": true,
    "operation": "pre_approval_gate",
    "angle": "correctness",
    "harness": "claude",
    "persona": "review",
    "prompt": "…" | null,
    "model": "…" | null,      // authoritative merged tier (kind:"angle")
    "fallback": false,
    "status": "resolved",     // diagnostic only: config-error | non-member | fallback | prompt-missing | resolved
    "warnings": [],
    "configErrors": []
  }

Conductor output (stdout, JSON), inherited settings (exit 0):
  {
    "ok": true, "harness": "codex", "kind": "conductor",
    "settings": { "model": null, "reasoningEffort": null },
    "nativeOverrides": {}, "configErrors": []
  }
Configured settings replace the corresponding null. Non-null model is emitted
as nativeOverrides.model and non-null reasoningEffort as
nativeOverrides.reasoning_effort; null fields are omitted from nativeOverrides.
With --harness codex, role output uses the same envelope with kind:"role" and role:<name>.
Config errors (exit 1) with --harness codex return the same shape with ok:false, both settings null,
nativeOverrides:{}, and configErrors containing the loader's error records.
Only exit 0 permits native dispatch. Pass nativeOverrides unchanged alongside
the authorized task/message and fork_turns:"none"; native rejection stops the
attempt without fallback. See skills/docs/main-agent-contract.md, Codex
coordinator dispatch, for the canonical initial/resumed caller contract.

${JQ_OUTPUT_USAGE}

Note: for this command, --silent's exit code always reflects \`ok\`, never the
--jq predicate's truthiness (the reviewer safety boundary overrides the
shared --jq/--silent composition described above).

Exit codes:
  0  ok: true  — config errors absent; conductor or role selected, or angle belongs to the operation's pool
  1  ok: false — config-layer errors present (any selector, role mode included), or angle does not belong to the operation's pool
  2  Argument/runtime error, or invalid --jq filter`;

const HARNESSES = new Set(["pi", "claude", "codex"]);

interface Options extends OutputOptions {
  gate: string | null;
  angle: string | null;
  harness: string | null;
  conductor: boolean;
  role: string | null;
}

export function parseResolveReviewerRoleCliArgs(argv: readonly string[]): Options {
  const parseError = buildParseError(USAGE);
  const options: Options = { help: false, gate: null, angle: null, harness: null, conductor: false, role: null };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      gate: { type: "string" },
      angle: { type: "string" },
      conductor: { type: "boolean" },
      role: { type: "string" },
      harness: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw unknownArgumentError(token.value, parseError, { help: true });
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "conductor") { if (token.inlineValue !== undefined) throw parseError("--conductor does not accept a value"); options.conductor = true; continue; }
    if (token.name === "gate") { options.gate = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "angle") { options.angle = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "role") { options.role = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "harness") { options.harness = requireTokenValue(token, parseError).trim(); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw unknownArgumentError(token.rawName, parseError, { help: true });
  }
  if (options.conductor || options.role !== null) {
    if ((options.conductor && options.role !== null) || options.gate !== null || options.angle !== null) throw parseError("--conductor/--role cannot be mixed with each other or --gate or --angle");
    const selector = options.conductor ? "--conductor" : "--role";
    if (options.role === "") throw parseError("--role requires a nonempty name");
    // cast: includes reads a null harness as no member.
    if (options.harness !== "codex" && !(["claude", "pi"].includes(options.harness as string) && options.role !== null)) throw parseError(`${selector} requires --harness codex${options.role !== null ? ", claude or pi" : ""}`);
    return options;
  }
  if (!options.gate) {
    throw parseError(`resolve-reviewer-role requires --gate <${REVIEW_OPERATIONS.join("|")}>`);
  }
  if (!REVIEW_OPERATIONS.includes(options.gate)) {
    throw parseError(`--gate must be one of ${REVIEW_OPERATIONS.join("|")} (got ${JSON.stringify(options.gate)})`);
  }
  if (!options.angle) throw parseError("resolve-reviewer-role requires --angle <name>");
  // `!== null` (not a truthiness check) so a whitespace-only --harness that
  // trims to "" is still rejected here, matching --gate/--angle's rejection
  // of the same input, instead of silently falling through to the env
  // default below.
  if (options.harness !== null && !HARNESSES.has(options.harness)) {
    throw parseError(`--harness must be one of pi|claude|codex (got ${JSON.stringify(options.harness)})`);
  }
  if (!options.harness) options.harness = resolveRuntimeHarness(process.env);
  return options;
}

/** The Agent `model` a Claude or Pi dispatcher passes for a routine role; null means pass none. */
function resolveAgentRoleModel({ config, errors = [] }: Awaited<ReturnType<typeof loadDevLoopConfig>>, role: string, harness: string) {
  return { ok: errors.length === 0, role, harness, model: errors.length ? null : resolveRoleModel(config, { role, harness }), configErrors: errors };
}

async function resolveRole(options: Options, repoRoot: string, stderr: CommandContext["stderr"]): Promise<{ ok: boolean }> {
  const loadResult = await loadDevLoopConfig({ repoRoot });
  const failure = configLoadFailure(loadResult);
  // stdout keeps the loader records; this line adds the repair.
  if (failure) stderr.write(`${new ConfigLoadFailedError(failure).message.replace(/\s+/gu, " ")}\n`);
  // cast: the parser sets a harness in every mode and the gate and angle in angle mode.
  const harness = options.harness as string;
  return options.role !== null && harness !== "codex" ? resolveAgentRoleModel(loadResult, options.role, harness)
    : options.conductor ? resolveConductorDispatch(loadResult, { harness })
    : options.role !== null ? resolveRoleDispatch(loadResult, { role: options.role, harness }) : resolveOperationReviewerRole(loadResult, {
    operation: options.gate,
    angle: options.angle,
    harness,
  // cast: the parser checks the gate, the angle and the harness.
  } as Parameters<typeof resolveOperationReviewerRole>[1]);
}

type Seams = { repoRoot?: string };
const formatWithUsage = (error: unknown) => formatCliError(error, { usage: USAGE });
const SHELL: CommandShell<Options, { ok: boolean }, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseResolveReviewerRoleCliArgs,
  operate: (options, { repoRoot = resolveRepoRoot(process.cwd()), stderr }) => resolveRole(options, repoRoot, stderr),
  argumentExit: 2,
  formatArgumentError: formatWithUsage,
  formatError: formatWithUsage,
  errorExit: () => 2,
  strictPaths: false,
  // The reviewer exit-code boundary is `result.ok`, also under --silent with --jq (a --jq predicate
  // of a blocked reviewer must not read exit 0); only an output-filter error (exit 2) overrides it.
  exitCode: (result, _options, code) => (code === 2 ? 2 : (result.ok ? 0 : 1)),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
