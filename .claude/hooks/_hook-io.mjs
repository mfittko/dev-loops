/**
 * Shared IO for Claude Code hook scripts (#773).
 *
 * Hooks receive the event payload as JSON on stdin and signal a PreToolUse decision either via
 * exit code 2 (stderr → Claude) or exit 0 with a `hookSpecificOutput` JSON object. We use the
 * structured JSON form so the deny reason is explicit. The decision logic itself lives in the
 * pure deciders in the vendored `./_hook-decisions.mjs` bundle — these helpers are only edge IO.
 * In a hook that installs `denyOnThrow()`, an uncaught throw denies the call.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { withHookMarker } from "./_bash-gate-decisions.mjs";

/**
 * Fail closed: Claude Code runs the tool call when a PreToolUse hook exits 1, so deny on any uncaught throw.
 * Failures during module loading happen before this runs and are not covered.
 */
export function denyOnThrow() {
  process.on("uncaughtException", (error) => {
    let line;
    try {
      line = String(error?.message ?? error).split(/[\r\n\u2028\u2029]/)[0].slice(0, 200);
    } catch {
      line = "unprintable error";
    }
    emitDeny(withHookMarker("HOOK_GUARD_FAILED", `${path.basename(process.argv[1])} failed, so it denies the call: ${line}`));
  });
}

/** Read and parse the hook payload from stdin (fd 0). Returns {} on empty/invalid input. */
export function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/** Emit a PreToolUse "deny" decision and exit 0. */
export function emitDeny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }) + "\n",
  );
  process.exit(0);
}

/** Allow the tool call (no objection) and exit 0. */
export function emitAllow() {
  process.exit(0);
}
