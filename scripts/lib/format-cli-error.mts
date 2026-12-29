// The ONE node:-builtins-only copy of the canonical CLI-error formatter
// (packages/core/src/github/review-threads.mts `formatCliError`) for scripts
// whose import closure MUST stay @dev-loops/core-free: the release workflows
// (release.yml / npm-publish.yml) run the release-script family with bare
// `node` BEFORE any install, so any transitive `@dev-loops/core` import would
// ERR_MODULE_NOT_FOUND at module load and crash the release. jq-output.mjs is
// on that closure (verify-release-approval imports it), so it imports this pure
// copy instead of ../_core-helpers.mjs (which re-exports from @dev-loops/core).
//
// Behavior is byte-identical to the canonical formatter and pinned by
// test/docs/format-cli-error.test.mjs (parity against the core export), the
// same drift-guard pattern direct-run.mjs uses.
//
// Renders the one shared { ok: false, error, hint?, recovery? } envelope every
// JSON-emitting gate CLI's main() catch block prints to stderr. `usage` is a
// PRESENCE check only: when the error carries a usage string (or a caller
// passes one), a one-line `hint` points at --help rather than inlining the
// multi-KB usage text into the JSON payload.

/** The fields that a CLI error can add to `Error`. */
interface CliError extends Error {
  code?: string;
  configError?: unknown;
  recovery?: unknown;
  usage?: unknown;
}

export function formatCliError(error: unknown, { usage }: { usage?: string } = {}): string {
  const payload: { ok: boolean; error: string; code?: string; configError?: unknown; recovery?: unknown; hint?: string } = { ok: false, error: error instanceof Error ? error.message : String(error) };
  // cast: a caller passes any thrown value. Each `as CliError` below reads an optional field behind an instanceof Error check.
  if (error instanceof Error && (error as CliError).code === "config_load_failed") {
    payload.code = (error as CliError).code;
    payload.configError = (error as CliError).configError;
  } else if (error instanceof Error && (error as CliError).code === "gate_artifact_out_of_band_write") {
    payload.code = (error as CliError).code;
  }
  // RECOVERY-COMMAND-REQUIRED: a refusal's one next command reaches the CLI output.
  if (error instanceof Error && typeof (error as CliError).recovery === "string") payload.recovery = (error as CliError).recovery;
  const hasUsage = (error instanceof Error && typeof (error as CliError).usage === "string") || typeof usage === "string";
  if (hasUsage) {
    payload.hint = "run with --help for usage";
  }
  return JSON.stringify(payload);
}
