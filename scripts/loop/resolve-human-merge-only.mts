#!/usr/bin/env node
/**
 * resolve-human-merge-only
 *
 * Prints the effective `autonomy.humanMergeOnly` invariant for the repo at `cwd` as `true`/`false`
 * on stdout. Used by the Claude PreToolUse bash-gate hook to enforce STOP-HUMAN-MERGE-001:
 * the hook bundle is self-contained and cannot import `@dev-loops/core`, so it defers this one
 * config resolution to this repo-root script and fails open (`false`) when the script is
 * unavailable. A config that does not load prints `true`. The loop-level merge safety already refuses merge under humanMergeOnly regardless
 * (lifecycle-state + handoff stopRules); this script lets the Bash gate add the same bound.
 */
import { loadSettingsForReport, resolveHumanMergeOnly } from "@dev-loops/core/config";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";

// Report read: the Bash gate hook fails open when this prints nothing, so it must answer.
// A load error prints `true`, because a broken file must not relax STOP-HUMAN-MERGE-001.
const result = await loadSettingsForReport({ repoRoot: resolveRepoRoot(process.cwd()) });
process.stdout.write(result.errors.length > 0 || resolveHumanMergeOnly(result.config) ? "true\n" : "false\n");
