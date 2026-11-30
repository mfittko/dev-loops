#!/usr/bin/env node
/**
 * emit-reviewer-blocked.mjs — the SANCTIONED wrapper that makes a LIVE
 * enforceReviewerUnitBound (@dev-loops/core/loop/reviewer-unit-bound) call and,
 * on a blocked result, writes the durable per-angle "blocked" artifact(s) a
 * scoped reviewer unit's own escape hatch produces (see
 * emit-fanout-dispatch.mjs's buildAngleNamingSuffix "Bounded reviewer
 * contract"). consolidate-fanin.mjs already fails the whole fan-in closed on
 * any "blocked" per-angle artifact — this is the only sanctioned producer of
 * one.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseCliTokens } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { HEAD_SHA_RE } from "./record-dispatch-prompt-layout.mjs";
import { sanitizeScopeSegment } from "./_dispatch-units.mjs";
import {
  HARNESS_VALUES,
  REVIEWER_UNIT_BUDGET_CAP,
  REVIEWER_UNIT_BUDGET_FLOOR,
  enforceReviewerUnitBound,
} from "@dev-loops/core/loop/reviewer-unit-bound";

const USAGE = `Usage: emit-reviewer-blocked.mjs --head-sha <sha> --angles <csv> --model-turns <n> --tool-calls <n> --findings-dir <dir> [--run <id>] [--completed-angles <csv>] [--max-model-turns <n> --max-tool-calls <n>] [--harness <pi|claude|codex>] [--unit-bound <n>] [--help]
Live reviewer-unit-bound enforcement: calls enforceReviewerUnitBound with the
given consumption/coverage and, only when it reports blocked, writes one
"blocked" per-angle findings artifact per unreviewed angle to --findings-dir —
the shape consolidate-fanin.mjs already refuses to consolidate as clean.
Required:
  --head-sha <sha>               The FULL 40- or 64-char hex reviewed head SHA.
  --angles <csv>                 Comma-separated assigned angle names (unit.angles).
  --model-turns <n>              Model turns consumed this unit (non-negative integer).
  --tool-calls <n>                Tool calls consumed this unit (non-negative integer).
  --findings-dir <dir>            Directory to write blocked artifact(s) into (created if absent).
Optional:
  --run <id>                    Round/run identifier (unit.run). Defaults to --head-sha
                                 when omitted — the round identity a reviewer always has.
  --completed-angles <csv>        Comma-separated angles actually covered before budget ran out.
  --max-model-turns <n>          The unit's model-turn budget, as printed in its dispatch suffix
                                 (${REVIEWER_UNIT_BUDGET_FLOOR.maxModelTurns}..${REVIEWER_UNIT_BUDGET_CAP.maxModelTurns}).
  --max-tool-calls <n>           The unit's tool-call budget, as printed in its dispatch suffix
                                 (${REVIEWER_UNIT_BUDGET_FLOOR.maxToolCalls}..${REVIEWER_UNIT_BUDGET_CAP.maxToolCalls}).
                                 Pass both or neither; neither enforces the floor budget.
  --harness <pi|claude|codex>     Dispatch harness label (unit.gateContext.harness).
  --unit-bound <n>              The round's recorded reviewer-unit angle bound (fanout.unitBound).
                                 Absent means 5.
Output (stdout, JSON):
  { "ok": true, "verdict": "blocked", "reason": "...", "unreviewedAngles": [...], "headSha": "...", "written": ["..."] }
  A refusal (exit 1) emits { "ok": false, "error": "..." }; the finished-artifact and unreadable-artifact refusals add "recovery".
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Blocked artifact(s) written
  1  Refused: the unit is within budget and fully covered (nothing to emit —
     write normal per-angle artifacts instead); a blocked result would overwrite
     a finished (non-blocked) findings artifact of an angle it blocks, which is
     refused with { "ok": false, "error", "recovery" } and leaves the artifact
     unchanged (an over-budget run that covered every angle is exempt); an
     existing artifact path that cannot be read (EACCES, EISDIR, EIO), which
     is refused the same way with "recovery" and writes nothing; or
     --jq predicate false
  2  Usage/argument error, an out-of-range budget, or a malformed
     unit/consumed shape rejected by enforceReviewerUnitBound itself`.trim();

const parseError = buildParseError(USAGE);

const FLAG_OPTIONS = {
  help: { type: "boolean", short: "h" },
  "head-sha": { type: "string" },
  run: { type: "string" },
  angles: { type: "string" },
  "completed-angles": { type: "string" },
  "model-turns": { type: "string" },
  "tool-calls": { type: "string" },
  "max-model-turns": { type: "string" },
  "max-tool-calls": { type: "string" },
  "findings-dir": { type: "string" },
  "unit-bound": { type: "string" },
  harness: { type: "string" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
};

function parseCsv(value) {
  return value.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

function parseNonNegativeInt(value, flag) {
  if (!/^\d+$/.test(value)) {
    throw parseError(`${flag} must be a non-negative integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

export async function main(argv = process.argv.slice(2), { mkdirFn = mkdir, writeFileFn = writeFile } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let values;
  try {
    ({ values } = parseCliTokens(argv, FLAG_OPTIONS, parseError));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  const flagValue = (name) => values.get(name) ?? null;
  const headShaArg = flagValue("head-sha");
  if (headShaArg === null || headShaArg === "" || !HEAD_SHA_RE.test(headShaArg)) {
    process.stderr.write(`${formatCliError(parseError(`--head-sha is required and must be the FULL 40- or 64-character hex head SHA${headShaArg ? ` (got ${JSON.stringify(headShaArg)})` : ""}.`))}\n`);
    return 2;
  }
  const headSha = headShaArg.toLowerCase();
  // --run is OPTIONAL: it defaults to --head-sha, the one round identity a
  // reviewer always has in hand, so the escape hatch is invokable without
  // inventing a run id.
  const runArg = flagValue("run");
  if (runArg === "") {
    process.stderr.write(`${formatCliError(parseError("--run must be non-empty when provided."))}\n`);
    return 2;
  }
  const run = runArg === null ? headSha : runArg;
  const anglesArg = flagValue("angles");
  if (anglesArg === null || anglesArg === "") {
    process.stderr.write(`${formatCliError(parseError("--angles is required and must be a non-empty comma-separated list."))}\n`);
    return 2;
  }
  const angles = parseCsv(anglesArg);
  const completedAnglesArg = flagValue("completed-angles");
  const completedAngles = completedAnglesArg === null ? undefined : parseCsv(completedAnglesArg);
  const modelTurnsArg = flagValue("model-turns");
  const toolCallsArg = flagValue("tool-calls");
  if (modelTurnsArg === null || modelTurnsArg === "" || toolCallsArg === null || toolCallsArg === "") {
    process.stderr.write(`${formatCliError(parseError("--model-turns and --tool-calls are required non-negative integers."))}\n`);
    return 2;
  }
  const maxModelTurnsArg = flagValue("max-model-turns");
  const maxToolCallsArg = flagValue("max-tool-calls");
  if (maxModelTurnsArg === "" || maxToolCallsArg === "" || (maxModelTurnsArg === null) !== (maxToolCallsArg === null)) {
    process.stderr.write(`${formatCliError(parseError("--max-model-turns and --max-tool-calls must be passed together as non-negative integers."))}\n`);
    return 2;
  }
  const findingsDir = flagValue("findings-dir");
  if (findingsDir === null || findingsDir === "") {
    process.stderr.write(`${formatCliError(parseError("--findings-dir is required and must be non-empty."))}\n`);
    return 2;
  }
  const unitBoundArg = flagValue("unit-bound");
  if (unitBoundArg === "" || (unitBoundArg !== null && !/^[1-9]\d*$/.test(unitBoundArg))) {
    process.stderr.write(`${formatCliError(parseError("--unit-bound must be a positive integer; omit the flag for the default of 5."))}\n`);
    return 2;
  }
  const harness = flagValue("harness");
  if (harness === "" || (harness !== null && !HARNESS_VALUES.includes(harness))) {
    process.stderr.write(`${formatCliError(parseError(`--harness must be one of: ${HARNESS_VALUES.join(", ")}${harness ? ` (got ${JSON.stringify(harness)})` : ""}.`))}\n`);
    return 2;
  }

  const jqArg = flagValue("jq");
  if (jqArg === "") {
    process.stderr.write(`${formatCliError(parseError("Invalid --jq value: must be non-empty."))}\n`);
    return 2;
  }
  const jq = jqArg === null ? undefined : jqArg;
  const silent = values.get("silent") === true;
  const jqSyntaxError = preflightJqFilter(jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const finish = (payload, ok) => emitResult(payload, { jq, silent, fields: values.get("fields"), ok });

  let modelTurns;
  let toolCalls;
  let result;
  try {
    modelTurns = parseNonNegativeInt(modelTurnsArg, "--model-turns");
    toolCalls = parseNonNegativeInt(toolCallsArg, "--tool-calls");
    const budget = maxModelTurnsArg === null ? undefined : {
      maxModelTurns: parseNonNegativeInt(maxModelTurnsArg, "--max-model-turns"),
      maxToolCalls: parseNonNegativeInt(maxToolCallsArg, "--max-tool-calls"),
    };
    result = enforceReviewerUnitBound({
      unit: { run, gateContext: { headSha, ...(harness ? { harness } : {}), ...(unitBoundArg === null ? {} : { unitBound: Number(unitBoundArg) }) }, angles },
      consumed: { modelTurns, toolCalls },
      completedAngles,
      budget,
    });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  if (result.ok === true) {
    return finish({ ok: false, error: "unit is within budget and fully covered — write normal per-angle artifacts, not a blocked result" }, false);
  }

  // An over-budget run whose reported coverage is nominally complete is still
  // untrustworthy per the primitive (budget exhaustion always blocks) — mark
  // every assigned angle blocked in that case, not just the (empty) unreviewed
  // list.
  const anglesToBlock = result.unreviewedAngles.length > 0 ? result.unreviewedAngles : result.unit.angles;

  try {
    await mkdirFn(findingsDir, { recursive: true });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // Issue 3416: a reviewer refused by the sentinel never overwrites a finished artifact (any verdict but blocked).
  // An over-budget run that covered every angle blocks them all, over its own clean artifacts, so the guard skips that case.
  const finished = [];
  const unreadable = [];
  for (const angle of result.unreviewedAngles.length > 0 ? anglesToBlock : []) {
    const existingPath = path.join(findingsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`);
    // Only a missing file (ENOENT) or invalid JSON means no finished artifact; any other read error (EACCES, EISDIR, EIO) could hide one.
    let existing = null;
    try {
      existing = JSON.parse(await readFile(existingPath, "utf8"));
    } catch (err) {
      if (err instanceof SyntaxError || err?.code === "ENOENT") existing = null;
      else unreadable.push(`${existingPath} (${err?.code ?? err?.message})`);
    }
    if (existing && typeof existing === "object" && existing.verdict !== "blocked") finished.push(existingPath);
  }
  if (unreadable.length > 0) {
    return finish({
      ok: false,
      error: `refusing to write a blocked artifact: could not read the existing findings artifact(s) ${unreadable.join(", ")} — a finished artifact may stand there, so nothing was written`,
      recovery: "stop: make the artifact path readable (or remove what blocks it), then re-run emit-reviewer-blocked.mjs; do not overwrite it by hand",
    }, false);
  }
  if (finished.length > 0) {
    return finish({
      ok: false,
      error: `refusing to overwrite finished findings artifact(s): ${finished.join(", ")} — no blocked artifact was written`,
      recovery: "stop: the finished artifact stands; write no further artifact for these angles and report the unit as refused to the coordinator",
    }, false);
  }

  const written = [];
  for (const angle of anglesToBlock) {
    // CANONICAL per-angle path: the SAME `<angle>.json` filename (only
    // sanitizeScopeSegment-d for filesystem safety) the scoped reviewer's own
    // normal artifact uses — see agents/review.agent.md's write-path
    // invariant. A same-head retry's normal artifact for this angle then
    // OVERWRITES this blocked one instead of coexisting beside a second,
    // hash-suffixed file; fan-in would otherwise see two artifacts for one
    // angle and fail closed ambiguously forever. Two DISTINCT angles that
    // happen to sanitize to the same filename is a pre-existing property of
    // the whole per-angle artifact scheme (every reviewer artifact uses
    // `<angle>.json`), not introduced here — out of scope for this producer.
    const base = sanitizeScopeSegment(angle) || "angle";
    const filename = `${base}.json`;
    const filePath = path.join(findingsDir, filename);
    const body = {
      angle,
      verdict: "blocked",
      headSha: result.headSha,
      findings: [],
      unreviewedAngles: result.unreviewedAngles,
      reason: result.reason,
      budget: { maxModelTurns: result.budget.maxModelTurns, maxToolCalls: result.budget.maxToolCalls },
    };
    try {
      await writeFileFn(filePath, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    } catch (err) {
      process.stderr.write(`${formatCliError(err)}\n`);
      return 2;
    }
    written.push(filePath);
  }

  return finish({ ok: true, verdict: result.verdict, reason: result.reason, unreviewedAngles: result.unreviewedAngles, headSha: result.headSha, written }, true);
}

if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
