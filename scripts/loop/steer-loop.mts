#!/usr/bin/env node
import { loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import {
  STEERING_KIND,
  STEERING_RESULT,
  classifySafePoint,
  normalizeSteeringEvent,
  normalizeSteeringState,
  createSteeringState,
  promoteQueuedSteering,
  submitSteering,
  getSteeringStatus,
} from "@dev-loops/core/loop/steering";
import { STATE } from "@dev-loops/core/loop/copilot-loop-state";
import {
  ACTIVE_STATE_FAMILY,
  deriveRunIdForInspectionTarget,
  SOURCE_MODE,
  TRUST,
} from "@dev-loops/core/loop/run-inspection";
import { inspectRun } from "./_inspect-run.mts";
import {
  defaultStateFilePath,
  defaultStateFilePathForTarget,
  loadStateFile,
  saveStateFile,
  validateSteeringStateTarget,
  withStateFileLock,
} from "./_steering-state-file.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, shellQuote } from "../_cli-primitives.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
const SUBMIT_USAGE = `Usage:
  steer-loop.mjs submit --repo <owner/name> --pr <number>
    --kind stop_at_next_safe_gate --directive <text> --seq <n>
    [--state-file <path>] [--copilot-input <path>] [--reviewer-input <path>]
    [--run-id <id>] [--event-id <id>]
  # Internal/testing mode only:
  steer-loop.mjs submit --run-id <id> --kind <kind> --directive <text> --seq <n>
    [--state-file <path>] [--loop-state <loop-state>] [--apply-mode <mode>]
    [--event-id <id>]
Submit a mid-flight steering directive to an active dev loop run.
Required:
  --kind <kind>           Steering kind
  --directive <text>      Operator payload / directive text
  --seq <n>               Positive integer sequence number (monotonically increasing per run)
  --run-id <id>           Target run identifier (required in low-level mode)
  --repo <owner/name>     Repository slug (required with --pr in operator-facing mode)
  --pr <number>           Pull request number (required with --repo in operator-facing mode)
Optional:
  --state-file <path>     Path to steering state JSON file (default: repo/pr mode => .pi/steering/<owner>/<repo>/pr-<n>.json; run-id mode => .pi/steering/<run-id>.json)
  --loop-state <state>    Current copilot loop state (low-level/testing mode only)
  --apply-mode <mode>     Application mode: immediate | next_safe_point (low-level/testing mode only)
  --event-id <id>         Unique event ID (default: auto-generated)
  --copilot-input <path>  Pre-built copilot snapshot JSON (operator-facing test mode)
  --reviewer-input <path> Pre-built reviewer snapshot JSON (operator-facing test mode)
Output (stdout, JSON):
  { "ok": true, "acknowledgement": { ... }, "result": { ... }, "steeringState": { ... } }
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }

${JQ_OUTPUT_USAGE}`.trim();
const STATUS_USAGE = `Usage:
  steer-loop.mjs status --run-id <id> [--state-file <path>]
  steer-loop.mjs status --repo <owner/name> --pr <number> [--state-file <path>]
Inspect the steering state for a run.
Choose exactly one target mode:
  --run-id <id>           Target run identifier
  --repo <owner/name>     Repository slug (required with --pr)
  --pr <number>           Pull request number (required with --repo)
Optional:
  --state-file <path>     Path to steering state JSON file (default: repo/pr mode => .pi/steering/<owner>/<repo>/pr-<n>.json; run-id mode => .pi/steering/<run-id>.json)
Output (stdout, JSON):
  { "ok": true, "status": { ... } }
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }

${JQ_OUTPUT_USAGE}`.trim();
const PROMOTE_USAGE = `Usage:
  steer-loop.mjs promote --run-id <id> --loop-state <state> [--state-file <path>]
  steer-loop.mjs promote --repo <owner/name> --pr <number>
    --loop-state <state> [--state-file <path>]
Explicitly promote queued steering to the effective stack when the caller knows
the loop has reached a safe point.
Choose exactly one target mode:
  --run-id <id>           Target run identifier
  --repo <owner/name>     Repository slug (required with --pr)
  --pr <number>           Pull request number (required with --repo)
Required:
  --loop-state <state>    Current copilot loop state
Optional:
  --state-file <path>     Path to steering state JSON file (default: repo/pr mode => .pi/steering/<owner>/<repo>/pr-<n>.json; run-id mode => .pi/steering/<run-id>.json)
Output (stdout, JSON):
  { "ok": true, "promotedCount": <n>, "promoted": [ ... ], "steeringState": { ... } }
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }

${JQ_OUTPUT_USAGE}`.trim();
const TOP_USAGE = `Usage:
  steer-loop.mjs <subcommand> [options]
Subcommands:
  submit   Submit a steering directive to an active dev loop run
  promote  Explicitly promote queued steering at a known loop state
  status   Inspect the steering state for a run
Run steer-loop.mjs <subcommand> --help for subcommand-specific help.`.trim();
const VALID_KINDS = new Set(Object.values(STEERING_KIND));
const VALID_APPLY_MODES = new Set(["immediate", "next_safe_point"]);
const VALID_LOOP_STATES = new Set(Object.values(STATE));
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
function usageError(message: string, usage: string) {
  return Object.assign(new Error(message), { usage });
}
function runIdMismatchError(persistedRunId: string, requestedRunId: string) {
  return new Error(
    `run-id mismatch: --state-file contains run ${JSON.stringify(persistedRunId)} but --run-id is ${JSON.stringify(requestedRunId)}. Use the correct --run-id or point --state-file at the right file.`
  );
}
function validateSafeRunId(runId: string, usage: string) {
  if (!SAFE_RUN_ID_RE.test(runId)) {
    throw usageError("--run-id must contain only letters, numbers, dot, underscore, or hyphen", usage);
  }
}
function parseRepoSlugOption(rawRepo: string, usage: string) {
  try {
    parseRepoSlug(rawRepo);
  } catch (error) {
    throw usageError(error instanceof Error ? error.message : String(error), usage);
  }
}
function parsePositiveIntegerOption(raw: string, flag: string, usage: string) {
  if (!/^\d+$/.test(raw) || Number(raw) === 0) {
    throw usageError(`${flag} must be a positive integer`, usage);
  }
  return Number(raw);
}
function readOneOf<T extends string>(value: string, allowed: Set<T>, flag: string, usage: string): T {
  if (!(allowed as Set<string>).has(value)) {
    throw usageError(`${flag} must be one of: ${[...allowed].join(", ")}`, usage);
  }
  return value as T;
}

interface TargetArgs extends OutputOptions {
  repo?: string;
  pr?: number;
  runId?: string;
  stateFile?: string;
}
interface SubmitArgs extends TargetArgs {
  kind?: string;
  directive?: string;
  seq?: number;
  loopState: string;
  loopStateExplicit: boolean;
  applyMode: string;
  eventId?: string;
  copilotInputPath?: string;
  reviewerInputPath?: string;
}
interface PromoteArgs extends TargetArgs {
  loopState?: string;
}
type SteerArgs =
  | ({ command: "submit" } & SubmitArgs)
  | ({ command: "status" } & TargetArgs)
  | ({ command: "promote" } & PromoteArgs)
  | (OutputOptions & { command?: undefined });

/** The values of one subcommand as the command line holds them, by camel-case flag name. */
type RawArgs = OutputOptions & Partial<Record<"runId" | "repo" | "pr" | "stateFile" | "kind" | "directive" | "seq" | "loopState" | "applyMode" | "eventId" | "copilotInput" | "reviewerInput", string>>;

const TARGET_OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "run-id": { type: "string" },
  repo: { type: "string" },
  pr: { type: "string" },
  "state-file": { type: "string" },
};
const SUBMIT_OPTIONS: Record<string, OptionSpec> = {
  ...TARGET_OPTIONS,
  kind: { type: "string" },
  // A directive can start with dashes, so the shared parser does not judge its value.
  directive: { type: "string", optional: true },
  seq: { type: "string" },
  "loop-state": { type: "string" },
  "apply-mode": { type: "string" },
  "event-id": { type: "string" },
  "copilot-input": { type: "string" },
  "reviewer-input": { type: "string" },
};
const PROMOTE_OPTIONS: Record<string, OptionSpec> = { ...TARGET_OPTIONS, "loop-state": { type: "string" } };

function parseRawArgs(argv: string[], table: Record<string, OptionSpec>, usage: string) {
  return parseCommandArgs<RawArgs>(argv, table, (message) => usageError(message, usage), { positionalLabel: null, flagPattern: /^--/u });
}
function readTarget(raw: RawArgs, usage: string): TargetArgs {
  const target: TargetArgs = { help: false, jq: raw.jq, silent: raw.silent, fields: raw.fields, stateFile: raw.stateFile };
  if (raw.runId !== undefined) {
    target.runId = raw.runId.trim();
    validateSafeRunId(target.runId, usage);
  }
  if (raw.repo !== undefined) {
    target.repo = raw.repo.trim();
    parseRepoSlugOption(target.repo, usage);
  }
  if (raw.pr !== undefined) target.pr = parsePositiveIntegerOption(raw.pr, "--pr", usage);
  return target;
}
export function parseSubmitCliArgs(argv: string[]): SubmitArgs {
  const defaults = { loopState: "ready_to_rerequest_review", loopStateExplicit: false, applyMode: "immediate" };
  const raw = parseRawArgs(argv, SUBMIT_OPTIONS, SUBMIT_USAGE);
  if (raw.help) return { ...defaults, help: true };
  if (raw.directive === "") throw usageError("Missing value for --directive", SUBMIT_USAGE);
  const options: SubmitArgs = {
    ...defaults,
    ...readTarget(raw, SUBMIT_USAGE),
    directive: raw.directive?.trim(),
    eventId: raw.eventId,
    copilotInputPath: raw.copilotInput,
    reviewerInputPath: raw.reviewerInput,
  };
  if (raw.kind !== undefined) options.kind = readOneOf(raw.kind, VALID_KINDS, "--kind", SUBMIT_USAGE);
  if (raw.seq !== undefined) options.seq = parsePositiveIntegerOption(raw.seq, "--seq", SUBMIT_USAGE);
  if (raw.loopState !== undefined) {
    options.loopState = readOneOf(raw.loopState, VALID_LOOP_STATES, "--loop-state", SUBMIT_USAGE);
    options.loopStateExplicit = true;
  }
  if (raw.applyMode !== undefined) options.applyMode = readOneOf(raw.applyMode, VALID_APPLY_MODES, "--apply-mode", SUBMIT_USAGE);
  if (!options.help) {
    if ((options.repo === undefined) !== (options.pr === undefined)) {
      throw usageError("--repo and --pr must be provided together", SUBMIT_USAGE);
    }
    if (!options.runId && options.repo === undefined) {
      throw usageError("--run-id is required, or both --repo and --pr must be provided together", SUBMIT_USAGE);
    }
    if (options.repo !== undefined && options.loopStateExplicit) {
      throw usageError("--loop-state is low-level/testing mode only; omit it when using --repo/--pr operator mode", SUBMIT_USAGE);
    }
    if (!options.kind) {
      throw usageError("--kind is required", SUBMIT_USAGE);
    }
    if (!options.directive || options.directive.length === 0) {
      throw usageError("--directive is required and must be non-empty", SUBMIT_USAGE);
    }
    if (options.seq === undefined) {
      throw usageError("--seq is required", SUBMIT_USAGE);
    }
  }
  return options;
}
export function parseStatusCliArgs(argv: string[]): TargetArgs {
  const raw = parseRawArgs(argv, TARGET_OPTIONS, STATUS_USAGE);
  if (raw.help) return { help: true };
  const options = readTarget(raw, STATUS_USAGE);
  if (!options.help) {
    if ((options.repo === undefined) !== (options.pr === undefined)) {
      throw usageError("--repo and --pr must be provided together", STATUS_USAGE);
    }
    if (options.runId && options.repo !== undefined) {
      throw usageError("Choose exactly one target mode: either --run-id or --repo/--pr", STATUS_USAGE);
    }
    if (!options.runId && options.repo === undefined) {
      throw usageError("--run-id is required, or both --repo and --pr must be provided together", STATUS_USAGE);
    }
  }
  return options;
}
export function parsePromoteCliArgs(argv: string[]): PromoteArgs {
  const raw = parseRawArgs(argv, PROMOTE_OPTIONS, PROMOTE_USAGE);
  if (raw.help) return { help: true };
  const options: PromoteArgs = readTarget(raw, PROMOTE_USAGE);
  if (raw.loopState !== undefined) options.loopState = readOneOf(raw.loopState, VALID_LOOP_STATES, "--loop-state", PROMOTE_USAGE);
  if (!options.help) {
    if ((options.repo === undefined) !== (options.pr === undefined)) {
      throw usageError("--repo and --pr must be provided together", PROMOTE_USAGE);
    }
    if (options.runId && options.repo !== undefined) {
      throw usageError("Choose exactly one target mode: either --run-id or --repo/--pr", PROMOTE_USAGE);
    }
    if (!options.runId && options.repo === undefined) {
      throw usageError("--run-id is required, or both --repo and --pr must be provided together", PROMOTE_USAGE);
    }
    if (options.loopState === undefined) {
      throw usageError("--loop-state is required", PROMOTE_USAGE);
    }
  }
  return options;
}
function deriveTargetRunId(options: TargetArgs) {
  if (options.repo !== undefined && options.pr !== undefined) {
    return deriveRunIdForInspectionTarget({ pr: options.pr });
  }
  // `!`: the parsers require --run-id or --repo with --pr.
  return options.runId!;
}
function resolveRequestedRunId(options: TargetArgs, usage: string) {
  const derivedRunId = deriveTargetRunId(options);
  if (options.runId && options.repo !== undefined && options.pr !== undefined && options.runId !== derivedRunId) {
    throw usageError(
      `run-id mismatch: explicit --run-id ${JSON.stringify(options.runId)} does not match derived run ${JSON.stringify(derivedRunId)} for --repo/--pr target`,
      usage,
    );
  }
  return derivedRunId;
}
function mapDisposition(resultCode: string) {
  switch (resultCode) {
    case STEERING_RESULT.APPLIED_NOW:
      return "applied_now";
    case STEERING_RESULT.QUEUED_FOR_SAFE_POINT:
      return "queued_for_safe_point";
    default:
      return "rejected";
  }
}
function buildReadbackPath({ repo, pr, runId, stateFilePath }: { repo?: string; pr?: number; runId: string; stateFilePath: string }) {
  const quotedStateFile = stateFilePath ? shellQuote(path.resolve(stateFilePath)) : null;
  const inspectionStateFileFlag = quotedStateFile ? ` --steering-state-file ${quotedStateFile}` : "";
  const statusStateFileFlag = quotedStateFile ? ` --state-file ${quotedStateFile}` : "";
  const quotedRepo = repo ? shellQuote(repo) : null;
  const quotedPr = pr !== undefined && pr !== null ? shellQuote(pr) : null;
  // Absolute paths, so the printed commands run from any repository.
  const script = (name: string) => `node ${shellQuote(fileURLToPath(new URL(name, import.meta.url)))}`;
  const inspection = quotedRepo && quotedPr
    ? `${script("./inspect-run.mts")} --repo ${quotedRepo} --pr ${quotedPr}${inspectionStateFileFlag}`
    : null;
  const steeringStatus = quotedRepo && quotedPr
    ? `${script("./steer-loop.mts")} status --repo ${quotedRepo} --pr ${quotedPr}${statusStateFileFlag}`
    : `${script("./steer-loop.mts")} status --run-id ${shellQuote(runId)}${statusStateFileFlag}`;
  return {
    inspection,
    steeringStatus,
  };
}
function buildAcknowledgement({
  repo,
  pr,
  runId,
  directiveKind,
  directiveText,
  resultCode,
  reason,
  reasonCode = null,
  inspectedState,
  safePointCategory,
  readbackPath,
}: {
  repo?: string;
  pr?: number;
  runId: string;
  directiveKind?: string;
  directiveText?: string;
  resultCode: string;
  reason: string | null;
  reasonCode?: string | null;
  inspectedState: string | undefined;
  safePointCategory: string | null;
  readbackPath: ReturnType<typeof buildReadbackPath>;
}) {
  return {
    runId,
    directiveKind,
    directive: directiveText,
    disposition: mapDisposition(resultCode),
    resultCode,
    reason,
    ...(reasonCode ? { reasonCode } : {}),
    inspectedState,
    safePointCategory,
    effectiveNow: resultCode === STEERING_RESULT.APPLIED_NOW,
    readbackPath,
    ...(repo && pr ? { target: { repo, pr } } : {}),
  };
}
function buildLowLevelResult({
  eventId,
  seq,
  resultCode,
  reason,
  reasonCode = null,
  acknowledgedAt = new Date().toISOString(),
}: { eventId: string; seq?: number; resultCode: string; reason: string | null; reasonCode?: string | null; acknowledgedAt?: string }) {
  return {
    eventId,
    seq,
    result: resultCode,
    reason,
    ...(reasonCode ? { reasonCode } : {}),
    acknowledgedAt,
  };
}
async function loadOrCreateSteeringState(filePath: string, runId: string, target: { repo: string; pr: number } | null = null) {
  const raw = await loadStateFile(filePath);
  const steeringState = raw !== null
    ? normalizeSteeringState(raw)
    : createSteeringState(runId, target);
  if (raw !== null && steeringState.runId !== runId) {
    throw runIdMismatchError(steeringState.runId, runId);
  }
  if (target !== null) {
    const validation = validateSteeringStateTarget(steeringState, {
      repo: target.repo,
      pr: target.pr,
      runId,
    });
    if (!validation.ok) {
      throw new Error(`state-file target mismatch: ${validation.reason}`);
    }
  }
  return steeringState;
}
// The rejection as plain data, or null when the inspected run can be steered.
function rejectUnsteerableInspection(inspection: Awaited<ReturnType<typeof inspectRun>>, runId: string) {
  const inspectedState = inspection.layers?.copilot?.currentState;
  const refuse = (reasonCode: string, reason: string, safePointCategory: string | null = null) => ({
    resultCode: STEERING_RESULT.REJECTED_UNSAFE_NOW,
    reasonCode,
    reason,
    inspectedState: inspectedState ?? "unknown",
    safePointCategory,
  });
  if (inspection.activeStateFamily !== ACTIVE_STATE_FAMILY) {
    return refuse(
      "inspection_unsupported_state_family",
      `inspection target family '${inspection.activeStateFamily}' is unsupported for operator-facing steering`,
    );
  }
  if (inspection.runId !== runId) {
    return refuse(
      "inspection_run_mismatch",
      `inspection run mismatch: expected ${JSON.stringify(runId)} but inspected ${JSON.stringify(inspection.runId)}`,
    );
  }
  const safePointCategory = typeof inspectedState === "string" ? classifySafePoint(inspectedState) : null;
  if (typeof inspectedState !== "string" || inspection.statusClass === "unknown") {
    return refuse(
      "inspection_target_unidentifiable",
      "target run could not be confidently identified from the inspection snapshot",
      safePointCategory,
    );
  }
  if (
    inspection.sourceMode !== SOURCE_MODE.LIVE_DETECTOR_BACKED
    || inspection.trust !== TRUST.AUTHORITATIVE
    || inspection.markers.missing.length > 0
    || inspection.markers.stale.length > 0
    || inspection.markers.conflicts.length > 0
  ) {
    const detail = [
      `sourceMode=${inspection.sourceMode}`,
      `trust=${inspection.trust}`,
      `missing=${inspection.markers.missing.length}`,
      `stale=${inspection.markers.stale.length}`,
      `conflicts=${inspection.markers.conflicts.length}`,
    ].join(", ");
    return refuse(
      "inspection_not_authoritative",
      `inspection snapshot is degraded or stale and cannot be steered safely (${detail})`,
      safePointCategory,
    );
  }
  return null;
}
interface Seams {
  cwd?: string;
}
type Runtime = CommandContext & Seams;

async function submit(options: SubmitArgs, { cwd = process.cwd(), env, ghCommand }: Runtime) {
  const runId = resolveRequestedRunId(options, SUBMIT_USAGE);
  const target = options.repo !== undefined && options.pr !== undefined
    ? { repo: options.repo, pr: options.pr }
    : null;
  const defaultTargetStateFilePath = target ? defaultStateFilePathForTarget(target, cwd) : defaultStateFilePath(runId, cwd);
  const stateFilePath = options.stateFile ?? defaultTargetStateFilePath;
  const readbackPath = buildReadbackPath({
    repo: options.repo,
    pr: options.pr,
    runId,
    stateFilePath,
  });
  const eventId = options.eventId ?? `evt-${randomUUID()}`;
  let persistedTargetMismatch: string | null | undefined = null;
  if (target !== null) {
    try {
      const rawExistingState = await loadStateFile(stateFilePath);
      if (rawExistingState !== null) {
        const normalizedExistingState = normalizeSteeringState(rawExistingState);
        const validation = validateSteeringStateTarget(normalizedExistingState, {
          repo: target.repo,
          pr: target.pr,
          runId,
        });
        if (!validation.ok) {
          persistedTargetMismatch = validation.reason;
        }
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      persistedTargetMismatch = `existing steering state is invalid: ${detail}`;
    }
  }
  let inspectedState: string | undefined = options.loopState;
  let safePointCategory: string | null = classifySafePoint(options.loopState);
  let validationRejection: { resultCode: string; reason: string; reasonCode?: string; inspectedState: string; safePointCategory: string | null; readbackPath?: ReturnType<typeof buildReadbackPath> } | null = null;
  if (options.repo !== undefined && options.pr !== undefined) {
    if (persistedTargetMismatch !== null) {
      validationRejection = {
        resultCode: STEERING_RESULT.REJECTED_UNSAFE_NOW,
        reason: `steering state file does not match the requested target (${persistedTargetMismatch})`,
        inspectedState: "unknown",
        safePointCategory: null,
        readbackPath: buildReadbackPath({
          repo: options.repo,
          pr: options.pr,
          runId,
          stateFilePath: defaultTargetStateFilePath,
        }),
      };
    } else {
      const inspection = await inspectRun({
        repo: options.repo,
        pr: options.pr,
        steeringStateFile: stateFilePath,
        copilotInputPath: options.copilotInputPath,
        reviewerInputPath: options.reviewerInputPath,
        // Submit reads neither the round metrics nor the lifecycle phase.
        includeLoopIterations: false,
      }, { env, ghCommand });
      inspectedState = inspection.layers?.copilot?.currentState;
      safePointCategory = inspectedState ? classifySafePoint(inspectedState) : null;
      const invalid = (reason: string) => ({
        resultCode: STEERING_RESULT.REJECTED_INVALID_OR_CONFLICTING,
        reason,
        inspectedState: inspectedState ?? "unknown",
        safePointCategory,
      });
      if (options.applyMode !== "immediate") {
        validationRejection = invalid("external operator submit does not accept --apply-mode overrides in this first slice");
      } else if (options.kind !== STEERING_KIND.STOP_AT_NEXT_SAFE_GATE) {
        validationRejection = invalid("external operator submit accepts only stop_at_next_safe_gate in this first slice");
      } else {
        validationRejection = rejectUnsteerableInspection(inspection, runId);
      }
    }
  }
  if (validationRejection !== null) {
    let steeringState;
    try {
      steeringState = await loadOrCreateSteeringState(stateFilePath, runId, target);
    } catch {
      steeringState = createSteeringState(runId, target);
    }
    const { resultCode, reason, reasonCode } = validationRejection;
    return {
      ok: true,
      acknowledgement: buildAcknowledgement({
        repo: options.repo,
        pr: options.pr,
        runId,
        directiveKind: options.kind,
        directiveText: options.directive,
        readbackPath,
        ...validationRejection,
      }),
      result: buildLowLevelResult({ eventId, seq: options.seq, resultCode, reason, reasonCode }),
      steeringState,
    };
  }
  const { steeringState: newState, result } = await withStateFileLock(stateFilePath, async () => {
    const steeringState = await loadOrCreateSteeringState(stateFilePath, runId, target);
    const event = normalizeSteeringEvent({
      eventId,
      runId,
      kind: options.kind,
      directive: options.directive,
      seq: options.seq,
      applyMode: options.applyMode,
      submittedAt: new Date().toISOString(),
    });
    // `!`: an inspection without a state is rejected above.
    const submission = submitSteering(event, steeringState, inspectedState!);
    await saveStateFile(stateFilePath, submission.steeringState);
    return submission;
  });
  const acknowledgement = buildAcknowledgement({
    repo: options.repo,
    pr: options.pr,
    runId,
    directiveKind: options.kind,
    directiveText: options.directive,
    resultCode: result.result,
    reason: result.reason,
    inspectedState,
    safePointCategory,
    readbackPath,
  });
  return { ok: true, acknowledgement, result, steeringState: newState };
}
async function status(options: TargetArgs, { cwd = process.cwd() }: Runtime) {
  const runId = resolveRequestedRunId(options, STATUS_USAGE);
  const target = options.repo !== undefined && options.pr !== undefined
    ? { repo: options.repo, pr: options.pr }
    : null;
  const stateFilePath = options.stateFile ?? (target ? defaultStateFilePathForTarget(target, cwd) : defaultStateFilePath(runId, cwd));
  const steeringState = await loadOrCreateSteeringState(stateFilePath, runId, target);
  return { ok: true, status: getSteeringStatus(steeringState) };
}
async function promote(options: PromoteArgs, { cwd = process.cwd() }: Runtime) {
  const runId = resolveRequestedRunId(options, PROMOTE_USAGE);
  const target = options.repo !== undefined && options.pr !== undefined
    ? { repo: options.repo, pr: options.pr }
    : null;
  const stateFilePath = options.stateFile ?? (target ? defaultStateFilePathForTarget(target, cwd) : defaultStateFilePath(runId, cwd));
  const promotedState = await withStateFileLock(stateFilePath, async () => {
    const steeringState = await loadOrCreateSteeringState(stateFilePath, runId, target);
    // `!`: the parser requires --loop-state.
    const nextState = promoteQueuedSteering(steeringState, options.loopState!);
    if (nextState.promoted.length > 0) {
      await saveStateFile(stateFilePath, nextState.steeringState);
    }
    return nextState;
  });
  return {
    ok: true,
    promotedCount: promotedState.promoted.length,
    promoted: promotedState.promoted,
    steeringState: promotedState.steeringState,
  };
}
function parseSteerCliArgs(argv: string[]): SteerArgs {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") return { help: true };
  if (subcommand === "submit") return { command: "submit", ...parseSubmitCliArgs(rest) };
  if (subcommand === "promote") return { command: "promote", ...parsePromoteCliArgs(rest) };
  if (subcommand === "status") return { command: "status", ...parseStatusCliArgs(rest) };
  throw usageError(`Unknown subcommand: ${subcommand}`, TOP_USAGE);
}
const SHELL: CommandShell<SteerArgs, object, Seams> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: ({ command }) => `${command === "submit" ? SUBMIT_USAGE : command === "status" ? STATUS_USAGE : command === "promote" ? PROMOTE_USAGE : TOP_USAGE}\n`,
  parse: parseSteerCliArgs,
  // Every run without a command is a help run, which ends before the operation.
  operate: (options, context) => (options.command === "submit" ? submit(options, context)
    : options.command === "promote" ? promote(options, context)
      : status(options as TargetArgs, context)),
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
