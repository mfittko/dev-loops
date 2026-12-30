// Re-export from shared library (Phase 2, issue #548)
export {
  parseCliTokens,
  parseCommandArgs,
  requireTokenValue,
  named,
  parsePositiveInteger,
  parseNonNegativeInteger,
  parseAllowedRefsCsv,
  parsePrNumber,
  parseIssueNumber,
  resolveBodyOrFile,
  runChild,
  shellQuote,
  assertPlausibleRef,
  assertGhSuccess,
  booleanFlagValue,
} from "@dev-loops/core/cli/primitives";

// A branch name that is safe to print into a shell command and to pass to git as `origin/<name>`.
export const isPlainBranchName = (value: unknown): boolean => typeof value === "string" && /^(?![-/])(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(value);
