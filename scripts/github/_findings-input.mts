// Shared --findings / --findings-file resolution for the gate findings-array
// consumers (write-gate-findings-log.mjs, post-gate-findings.mjs). The two
// tools previously carried a byte-identical 24-line resolveFindings() copy;
// only the flag-resolution plumbing (mutual exclusion, file read, JSON parse)
// is shared here — each tool keeps its own `validate(parsed, flagLabel)`
// callback since their per-element validation intentionally differs (e.g.
// disposition enforcement).
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mts";

// The consolidate-fanin CLI's `--ledger-out` writes a wrapper object
// `{ overallVerdict, findings }` (the consolidator's computed verdict carried
// alongside the flat findings it already wrote) rather than a bare array, so
// the consolidator's computed verdict flows downstream to the durable ledger
// (write-gate-findings-log.mjs) without an orchestrator hand-off — the same
// defect shape (#1616) a caller-passed `--verdict` reproduces. A bare array
// (the legacy shape, and any hand-authored `--findings` input) is still
// accepted: `overallVerdict` is simply absent, and the consumer keeps today's
// behavior. Returns `{ findings, overallVerdict }` — `findings` is
// the value the caller's `validate` callback receives (always the array,
// unwrapped); `overallVerdict` is passed through UNVALIDATED (the consumer
// that records it validates it) and is absent on a bare-array/legacy input.
// A wrapper `provenance` field is never returned: the findings log writer
// takes provenance from the keyed fan-in ledger only.
// `verifiedItems` (the reviewer-verified AC/DoD labels), `artifactDigests` and
// judge-pass's `judgeExecution` stamp pass through the same way, unvalidated here.
function unwrapFindingsPayload(parsed: any) {
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.findings)) {
    return { findings: parsed.findings, overallVerdict: parsed.overallVerdict, verifiedItems: parsed.verifiedItems, artifactDigests: parsed.artifactDigests, priorItems: parsed.priorItems, followUpFromHead: parsed.followUpFromHead, judgeExecution: parsed.judgeExecution };
  }
  return { findings: parsed, overallVerdict: undefined, verifiedItems: undefined, artifactDigests: undefined, priorItems: undefined, followUpFromHead: undefined, judgeExecution: undefined };
}

/**
 * Resolve a findings array from either `--findings` (inline JSON) or
 * `--findings-file` (a path to the same JSON) — mutually exclusive, identical
 * read/parse handling either way. The parsed value is validated/normalized by
 * the caller-supplied `validate` callback. Returns
 * `{ findings, overallVerdict }` so a consolidator-produced wrapper object
 * (`{ overallVerdict, findings }`, written by consolidate-fanin.mjs's
 * `--ledger-out`, or hand-authored by any other caller) threads its computed
 * verdict through to the consumer alongside the findings array; a bare array
 * input leaves it undefined.
 *
 * @param {{ findings?: string, findingsFile?: string }} options
 * @param {{ parseError: (message: string) => Error, validate: (parsed: unknown, flagLabel: string) => unknown[] }} deps
 * @returns {Promise<{ findings: unknown[], overallVerdict?: unknown }>}
 */
export async function resolveFindingsInput(options: { findings?: string; findingsFile?: string }, { parseError, validate }: { parseError: (message: string) => Error; validate: (parsed: unknown, flagLabel: string) => any[] }) {
  if (options.findings !== undefined && options.findingsFile !== undefined) {
    throw parseError("--findings and --findings-file are mutually exclusive; pass only one");
  }
  let parsed;
  let flagLabel;
  let sealed = false;
  if (options.findingsFile !== undefined) {
    let raw;
    try {
      try {
        raw = await readSealed(options.findingsFile, { requireSeal: true });
        sealed = true;
      } catch (error: any) {
        // Legacy files still supply findings, but cannot attest the original fan-in verdict.
        if (error?.code !== "ENOENT") throw error;
        raw = await readSealed(options.findingsFile);
      }
    } catch (err: any) {
      if (err?.code === OUT_OF_BAND_WRITE) throw Object.assign(err, { recovery: "regenerate the file with the step that wrote it, then rerun the write" });
      throw parseError(`Cannot read --findings-file "${options.findingsFile}": ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw parseError(`--findings-file "${options.findingsFile}" must contain valid JSON`);
    }
    flagLabel = "--findings-file";
  } else if (options.findings === undefined) {
    throw parseError("Either --findings <json> or --findings-file <path> is required");
  } else {
    try {
      parsed = JSON.parse(options.findings);
    } catch {
      throw parseError("--findings must be valid JSON");
    }
    flagLabel = "--findings";
  }
  const { findings: payload, ...passThrough } = unwrapFindingsPayload(parsed);
  return { findings: validate(payload, flagLabel), ...passThrough, faninVerdict: sealed ? parsed?.faninVerdict : undefined };
}
