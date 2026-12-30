/**
 * UI review recipes: the boot recipe and the drive recipe of a checkout.
 */
import { UI_RUN_DEFAULTS } from "./config.mts";
import type { ConfigInput } from "./config.mts";
import { trimmedOrNull } from "../loop/normalize.mts";

/**
 * Default destructive-migration signal: SQL that drops or wipes data, matched
 * (case-insensitive, per line) against the migration STATUS OUTPUT. Only detects
 * destructive intent when the status output is itself SQL-bearing; against a
 * status output of migration ids/filenames it matches nothing and the guard is
 * inert, so such a project MUST override `uiReview.run.migrate.destructivePattern`
 * (or emit the SQL/marker from `statusCommand`).
 */
export const DEFAULT_DESTRUCTIVE_MIGRATION_PATTERN =
  "\\b(DROP\\s+(TABLE|COLUMN|DATABASE|SCHEMA)|TRUNCATE|DELETE\\s+FROM|ALTER\\s+TABLE\\s+.*\\bDROP\\b)";

/**
 * Resolve the ui-review provision+boot run recipe. Returns null when no
 * `uiReview.run.command` is declared — a stated stop reason (no app is ever
 * guessed). Numeric probe bounds fall back to defaults defensively for
 * programmatically-built config objects that bypass schema defaulting.
 */
export function resolveUiReviewRunRecipe(config: ConfigInput) {
  const run = config?.uiReview?.run;
  if (!run || typeof run.command !== "string" || run.command.trim().length === 0) return null;
  if (typeof run.readyUrl !== "string" || run.readyUrl.trim().length === 0) return null;
  const migrate = run.migrate
    ? {
        statusCommand: run.migrate.statusCommand,
        applyCommand: run.migrate.applyCommand,
        destructivePattern: run.migrate.destructivePattern ?? DEFAULT_DESTRUCTIVE_MIGRATION_PATTERN,
      }
    : null;
  const rowTeardown =
    run.rowTeardown && typeof run.rowTeardown.deleteCommand === "string" && run.rowTeardown.deleteCommand.trim().length > 0
      ? { deleteCommand: run.rowTeardown.deleteCommand.trim() }
      // deleteCommand wins on an invalid both-keys config, so rows are never claimed removed.
      : run.rowTeardown?.withWorktree === true ? { withWorktree: true as const } : null;
  return {
    command: run.command.trim(),
    readyUrl: run.readyUrl.trim(),
    readyTimeoutMs: Number.isInteger(run.readyTimeoutMs) ? run.readyTimeoutMs : UI_RUN_DEFAULTS.readyTimeoutMs,
    readyIntervalMs: Number.isInteger(run.readyIntervalMs) ? run.readyIntervalMs : UI_RUN_DEFAULTS.readyIntervalMs,
    cwd: trimmedOrNull(run.cwd),
    migrate,
    rowTeardown,
  };
}

/**
 * Default server-log exception signal for the drive stage's log tail. Matched
 * (case-insensitive, per line) against the tailed server-log text. This is a
 * HEURISTIC default tuned for common framework logs (a 5xx status, an
 * uncaught/unhandled marker, an exception/traceback). A project whose log format
 * these miss MUST override `uiReview.serverLogExceptionPattern` to match its own
 * server log — the default cannot detect what its log never prints.
 */
export const DEFAULT_SERVER_LOG_EXCEPTION_PATTERN =
  "\\b(5\\d{2}\\b|Internal Server Error|Unhandled|Uncaught|Traceback|Exception|FATAL|\\bERROR\\b)";

/**
 * Resolve the ui-review drive recipe (Stage 2). Returns null when no
 * `uiReview.login` is declared — a stated stop reason (it cannot authenticate,
 * so it drives nothing). The server-log exception pattern falls back to the
 * shipped heuristic default when a `serverLogPath` is set without one.
 */
export function resolveUiReviewDriveRecipe(config: ConfigInput) {
  const ui = config?.uiReview;
  const login = ui?.login;
  if (!login || typeof login.loginUrl !== "string" || login.loginUrl.trim().length === 0) return null;
  if (typeof login.submitSelector !== "string" || login.submitSelector.trim().length === 0) return null;
  if (typeof login.successSelector !== "string" || login.successSelector.trim().length === 0) return null;
  const serverLogPath = trimmedOrNull(ui!.serverLogPath); // `!`: a `login` exists only inside `uiReview`
  return {
    login: {
      loginUrl: login.loginUrl.trim(),
      usernameSelector: login.usernameSelector ?? null,
      usernameValue: login.usernameValue ?? null,
      passwordSelector: login.passwordSelector ?? null,
      passwordValue: login.passwordValue ?? null,
      submitSelector: login.submitSelector.trim(),
      successSelector: login.successSelector.trim(),
    },
    interstitials: Array.isArray(ui!.interstitials)
      ? ui!.interstitials.map((i) => ({ selector: i.selector }))
      : [],
    flows: Array.isArray(ui!.flows) ? ui!.flows : [],
    caps: ui!.caps ?? {},
    light: ui!.light ?? null,
    serverLogPath,
    serverLogExceptionPattern:
      typeof ui!.serverLogExceptionPattern === "string" && ui!.serverLogExceptionPattern.trim().length > 0
        ? ui!.serverLogExceptionPattern.trim()
        : DEFAULT_SERVER_LOG_EXCEPTION_PATTERN,
  };
}
