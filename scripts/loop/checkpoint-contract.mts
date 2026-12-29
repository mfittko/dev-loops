#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { normalizeCheckpointCycleIdentity, normalizeRetroProvenance, RETROSPECTIVE_PROVENANCE } from "@dev-loops/core/loop/public-dev-loop-routing";
import { resolveMainWorktreeRoot } from "./_repo-root-resolver.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { formatCliError } from "../_core-helpers.mts";

export const CHECKPOINT_FILE = ".pi/dev-loop-retrospective-checkpoint.json";
const ALLOWED_STATES = new Set(["required", "complete", "skipped", "none", "missing"]);
const REPO_SHAPE_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FULL_MERGE_COMMIT_RE = /^[0-9a-f]{40}$/i;

const USAGE = `Usage: dev-loops checkpoint-contract --state <state> [--notes <text>] [--reason <text>]
       [--repo <owner/name> --pr <number> --merge-commit <full-40-hex-sha>]

Write .pi/dev-loop-retrospective-checkpoint.json using the retrospective contract format.

Required:
  --state <state>          Checkpoint state (required, complete, skipped, none, missing)

Optional:
  --notes <text>           Required when --state is complete (non-blank)
  --reason <text>          Required when --state is skipped (non-blank)
  --retro-context <c>      Required when --state is complete: MUST be "fresh".
                           Pins that the retrospective was produced by a
                           fresh-context, independent dispatch (issue #1870).
                           "inline" (self-authored by the working context) is
                           rejected — an inline retro fails the checkpoint.
  --record-source <path>   Required when --state is complete (non-blank): path
                           of the agent/subagent tool-call record (transcript
                           or journal artifact) the fresh-context retro was
                           seeded with. The file must exist, be non-empty and
                           contain the --merge-commit oid, otherwise the CLI
                           refuses with retro_artifact_missing.
  --repo <owner/name>      Cycle identity. MUST be provided together (with
  --pr <number>            --pr and --merge-commit) when --state is complete
  --merge-commit <sha>     or skipped, so a later reader can tell WHICH cycle
                           it discharges — a complete/skipped record with no
                           identity can never be told apart from a stale one.
                           Optional for required/missing. Not accepted with
                           --state none. --repo must be owner/name shape;
                           --merge-commit must be the full 40-character commit
                           oid, never an abbreviated/short sha.

${JQ_OUTPUT_USAGE}`;

type Payload = Parameters<typeof buildRetrospectiveCheckpointPayload>[0];

interface Options extends OutputOptions, Payload {}

/** The parsed values before the checks. */
interface Values extends OutputOptions {
  state?: string;
  notes?: string;
  reason?: string;
  repo?: string;
  pr?: string;
  mergeCommit?: string;
  retroContext?: string;
  recordSource?: string;
}

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

/**
 * Resolve the checkpoint file's REPO ROOT — the main git checkout — from any
 * cwd inside the repo's worktree family (the main checkout, a dev-loop
 * worktree, or a subdirectory of either).
 *
 * `.pi/dev-loop-retrospective-checkpoint.json` is gitignored and lives ONCE
 * per repo, not once per worktree. Resolving it cwd-relative let a worktree's
 * write get silently discarded the moment the worktree is removed (e.g. the
 * post-merge cleanup step) and let the main checkout and a worktree of the
 * same repo disagree about the checkpoint state depending on which one last
 * wrote it. The read path in `scripts/loop/_retrospective-checkpoint.mts` uses this exact same
 * helper so read and write always address one file.
 *
 * This is `resolveMainWorktreeRoot`: the main worktree regardless of which
 * worktree of the same repo `cwd` is inside, ignoring an ambient GIT_DIR, and
 * `cwd` itself when it is not inside a git repo.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function resolveCheckpointRepoRoot(cwd: string) {
  return resolveMainWorktreeRoot(cwd);
}

export function buildRetrospectiveCheckpointPayload({ state, notes = null, reason = null, identity = null, provenance = null }: {
  state: string;
  notes?: string | null;
  reason?: string | null;
  identity?: Parameters<typeof normalizeCheckpointCycleIdentity>[0] | null;
  provenance?: Parameters<typeof normalizeRetroProvenance>[0] | null;
}, now = new Date()) {
  const timestamp = now.toISOString();
  const normalizedIdentity = identity != null ? normalizeCheckpointCycleIdentity(identity) : null;
  const identityField = normalizedIdentity ? { identity: normalizedIdentity } : {};
  // Provenance is a `complete`-only field: normalize/validate it only when the
  // payload will actually carry it, so a caller-supplied provenance object for
  // a non-complete state is ignored (not normalized, not validated, not
  // attached) rather than rejected.
  const normalizedProvenance = state === "complete" && provenance != null ? normalizeRetroProvenance(provenance) : null;
  // Fail closed at WRITE time too: silently dropping an invalid provenance
  // would let a programmatic caller write a `complete` record that only fails
  // closed at read time, with no signal at the write. A null provenance
  // (absent) stays the CLI's legitimate "not provided" shape — the CLI itself
  // rejects `complete` without provenance, but the payload builder stays
  // permissive about absence for direct callers, mirroring identity handling.
  if (state === "complete" && provenance != null && normalizedProvenance === null) {
    throw new Error(`Invalid retrospective provenance for state "complete": must pin a fresh-context pass over the agent/subagent tool-call record (RETRO-FRESH-CONTEXT-MANDATORY)`);
  }
  const provenanceField = normalizedProvenance ? { provenance: normalizedProvenance } : {};
  if (state === "complete") return { state, completedAt: timestamp, notes, ...identityField, ...provenanceField };
  if (state === "skipped") return { state, skippedAt: timestamp, reason, ...identityField };
  if (state === "required") return { state, triggeredAt: timestamp, ...identityField };
  if (state === "missing") return { state, triggeredAt: timestamp, ...identityField };
  if (state === "none") return { state };
  throw new Error(`Unsupported state: ${state}`);
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  silent: { type: "boolean", short: "s", inline: "refuse" },
  state: { type: "string" },
  notes: { type: "string" },
  reason: { type: "string" },
  repo: { type: "string" },
  pr: { type: "string" },
  "merge-commit": { type: "string" },
  "retro-context": { type: "string" },
  "record-source": { type: "string" },
};

function parseCliArgs(argv: string[]): Options {
  const values = parseCommandArgs<Values>(argv, OPTIONS, parseError, { positionalLabel: null });
  // --help reads no other field.
  if (values.help) return { help: true, state: "" };

  if (!values.state) throw parseError("Missing required option: --state");
  const state = values.state;
  if (!ALLOWED_STATES.has(state)) {
    throw parseError(`--state must be one of: ${[...ALLOWED_STATES].join(", ")}`);
  }
  // Trimmed truthiness (not bare `!values.notes`) so a whitespace-only value
  // is rejected here rather than silently written as blank content — the
  // same standard the identity flags below already hold themselves to.
  if (state === "complete" && !values.notes?.trim()) {
    throw parseError('state "complete" requires --notes');
  }
  if (state === "skipped" && !values.reason?.trim()) {
    throw parseError('state "skipped" requires --reason');
  }

  const { mergeCommit } = values;
  const hasIdentityFlag = values.repo !== undefined || values.pr !== undefined || mergeCommit !== undefined;
  if (hasIdentityFlag && state === "none") {
    throw parseError("--state none does not accept a cycle identity; --repo/--pr/--merge-commit only apply to required/complete/skipped/missing");
  }
  // `complete`/`skipped` MUST carry an identity: without one, a later reader
  // can never tell WHICH cycle the record discharges, so it would fail closed
  // forever (and re-running the identical command could never clear it,
  // since state stays unchanged run to run without an identity delta).
  if ((state === "complete" || state === "skipped") && !hasIdentityFlag) {
    throw parseError(`state "${state}" requires a cycle identity: --repo, --pr, and --merge-commit together`);
  }
  let identity = null;
  if (hasIdentityFlag) {
    // Trim before the truthiness check so a whitespace-only value (which is
    // truthy) is rejected here rather than silently normalizing away to an
    // invalid identity that gets dropped without a word.
    if (!values.repo?.trim() || values.pr === undefined || !mergeCommit?.trim()) {
      throw parseError("--repo, --pr, and --merge-commit must be provided together to record a cycle identity");
    }
    if (!REPO_SHAPE_RE.test(values.repo.trim())) {
      throw parseError("--repo must be in owner/name shape");
    }
    if (!FULL_MERGE_COMMIT_RE.test(mergeCommit.trim())) {
      throw parseError("--merge-commit must be the full 40-character commit oid, not an abbreviated/short sha — a short sha can never match on a later read and would leave the checkpoint permanently stale");
    }
    const prNumber = parsePositiveInteger(values.pr, "--pr", parseError);
    identity = { repo: values.repo, prNumber, mergeCommit };
    if (normalizeCheckpointCycleIdentity(identity) === null) {
      throw parseError("--repo, --pr, and --merge-commit must form a valid cycle identity");
    }
  }

  // Fresh-context provenance validation for `complete` — runs after the
  // identity block above so identity errors take precedence
  // (RETRO-FRESH-CONTEXT-MANDATORY: an inline self-authored retro is rejected
  // outright, and so is a complete record with no provenance at all — the
  // reader fails closed on both).
  let provenance = null;
  if (state === "complete") {
    const retroContext = values.retroContext?.trim().toLowerCase();
    if (!retroContext) {
      throw parseError('state "complete" requires --retro-context fresh (RETRO-FRESH-CONTEXT-MANDATORY: the retrospective must be a fresh-context, independent pass over the tool-call record — an inline self-authored retro fails the checkpoint)');
    }
    if (retroContext === RETROSPECTIVE_PROVENANCE.CONTEXT_INLINE) {
      throw parseError('retro-context "inline" is rejected (RETRO-FRESH-CONTEXT-MANDATORY): an inline, self-authored retrospective fails the checkpoint. Dispatch a fresh-context pass seeded with the full tool-call record, then record with --retro-context fresh');
    }
    if (retroContext !== RETROSPECTIVE_PROVENANCE.CONTEXT_FRESH) {
      throw parseError(`--retro-context must be "${RETROSPECTIVE_PROVENANCE.CONTEXT_FRESH}" (got "${retroContext}")`);
    }
    if (!values.recordSource?.trim()) {
      throw parseError('state "complete" requires --record-source (RETRO-FRESH-CONTEXT-MANDATORY: the path of the agent/subagent tool-call record the fresh-context retro was seeded with)');
    }
    // The record must actually exist and carry content: a retro attested
    // against a record that does not exist is rejected at write time rather
    // than shipping an unverifiable provenance pointer.
    const recordSource = values.recordSource.trim();
    const recordPath = path.isAbsolute(recordSource) ? recordSource : path.resolve(process.cwd(), recordSource);
    let recordStat = null;
    try {
      recordStat = statSync(recordPath);
    } catch {
      recordStat = null;
    }
    if (!recordStat?.isFile() || recordStat.size === 0) {
      throw parseError(`retro_artifact_missing: --record-source must resolve to an existing, non-empty file (the agent/subagent tool-call record the fresh-context retro was seeded with): ${recordPath}`);
    }
    // The record must name this cycle: a present-but-unrelated file is hollow evidence.
    // A complete state holds an identity here, so the commit is set.
    const commit = mergeCommit!.trim();
    if (!readFileSync(recordPath, "utf8").toLowerCase().includes(commit.toLowerCase())) {
      throw parseError(`retro_artifact_missing: --record-source ${recordPath} does not contain the cycle's merge commit ${commit}`);
    }
    // Delegate shape ownership to the core normalizer — the CLI validates the
    // two flag values above, but never hand-builds the canonical provenance
    // object. Values are pre-validated, so a null result here is unreachable.
    provenance = normalizeRetroProvenance({
      context: retroContext,
      seededFrom: RETROSPECTIVE_PROVENANCE.SEEDED_FROM_RECORD,
      recordSource,
    });
    if (provenance === null) {
      throw parseError("internal error: validated provenance failed normalization");
    }
  } else if (values.retroContext !== undefined || values.recordSource !== undefined) {
    throw parseError("--retro-context/--record-source only apply to --state complete");
  }

  return {
    state,
    notes: values.notes ?? null,
    reason: values.reason ?? null,
    identity,
    provenance,
    jq: values.jq,
    fields: values.fields,
    silent: values.silent,
  };
}

async function operate({ state, notes, reason, identity, provenance }: Options) {
  const payload = buildRetrospectiveCheckpointPayload({ state, notes, reason, identity, provenance });
  const checkpointPath = path.join(resolveCheckpointRepoRoot(process.cwd()), CHECKPOINT_FILE);
  await mkdir(path.dirname(checkpointPath), { recursive: true });
  await writeFile(checkpointPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { ok: true, path: CHECKPOINT_FILE, checkpoint: payload };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
