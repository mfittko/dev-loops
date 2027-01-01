// Shared `--timeout <seconds>` parse for the wait/probe scripts (issue 2755).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { resolveRepoRoot } from "./repo-root.mts";

const NON_NEGATIVE_NUMBER = /^\d+(?:\.\d+)?$/u;

/** Raw flag values in (undefined when absent); the budget in milliseconds out, undefined when the flag is absent. */
export function resolveTimeoutMs({ timeout }: { timeout?: string }): number | undefined {
  if (timeout !== undefined) {
    if (!NON_NEGATIVE_NUMBER.test(timeout)) throw new Error("--timeout must be a non-negative number of seconds");
    const seconds = Number(timeout);
    // A positive value never rounds to 0, which means "one immediate check".
    const ms = seconds > 0 ? Math.max(1, Math.round(seconds * 1000)) : 0;
    if (!Number.isFinite(ms)) throw new Error("--timeout must be a non-negative number of seconds");
    return ms;
  }
  return undefined;
}

/** Validate the internal --baseline-sha value: a full 40-character lowercase hex SHA. */
export function parseBaselineSha(value: string, parseError: (message: string) => Error): string {
  const sha = value.trim();
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw parseError("--baseline-sha must be a full 40-character lowercase hex SHA");
  return sha;
}

// A subagent's foreground Bash call is moved to the background after 180 s,
// so one invocation waits at most WAIT_CAP_MS and a longer request is split across re-issues.
export const WAIT_CAP_MS = 170_000;

/** Requested budget in (0 stays 0: one immediate check); this invocation's budget and what is left for the re-issue out. */
export function capWait(requestedMs: number): { timeoutMs: number; remainingMs: number } {
  return requestedMs > WAIT_CAP_MS ? { timeoutMs: WAIT_CAP_MS, remainingMs: requestedMs - WAIT_CAP_MS } : { timeoutMs: requestedMs, remainingMs: 0 };
}

export const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/u.test(word) ? word : shellQuote(word));

/** The reissue launcher: the sanctioned `dev-loops-run --repo-root <checkout> <repo-relative script>` form (WORKTREE-SCRIPT-LAUNCHER-CWD), so the re-issue keeps the original checkout from any cwd. */
export const scriptCommand = (importMetaUrl: string): string => `dev-loops-run --repo-root ${shellWord(resolveRepoRoot(process.cwd()))} ${shellWord(path.relative(fileURLToPath(new URL("../..", import.meta.url)), fileURLToPath(importMetaUrl)).replace(/\.mts$/u, ".mjs"))}`;

/** The command of a wait that starts over at the current head: the call without its carried baseline. It keeps `--timeout`, so after a re-issue it waits only for the rest of the caller's budget. */
export function freshWaitCommand(command: string, argv: string[]): string {
  const carried = ["--baseline-sha", "--stall-started-at-ms"];
  const kept = argv.filter((token, i) => !carried.includes(argv[i - 1]) && !carried.some((flag) => token === flag || token.startsWith(`${flag}=`)));
  return [command, ...kept.map(shellWord)].join(" ");
}

/**
 * The fields a capped wait adds to its non-terminal result: `outcome: "pending"` and the exact
 * command to re-issue, with the original args minus the timeout flags and `--timeout <remaining>`.
 * `carry` maps flag name to value: the first call's wait state (baseline, stall start) rides the
 * re-issue so a resumed call keeps it; a flag already in `argv` is replaced, a null value is skipped,
 * `true` carries a bare flag.
 */
export function pendingFields({ remainingMs, command, argv, carry = {} }: { remainingMs: number; command: string; argv: string[]; carry?: Record<string, string | number | boolean | null | undefined> }) {
  const skipWithValue = new Set(["--timeout", ...Object.keys(carry).filter((flag) => carry[flag] !== true)]);
  const carriedWithValue = (token: string) => Object.keys(carry).some((flag) => carry[flag] !== true && token.startsWith(`${flag}=`));
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (skipWithValue.has(argv[i])) i += 1;
    else if (carry[argv[i]] !== true && !/^--timeout=/u.test(argv[i]) && !carriedWithValue(argv[i])) kept.push(argv[i]);
  }
  const carried = Object.entries(carry).filter(([, value]) => value != null).flatMap(([flag, value]) => (value === true ? [flag] : [flag, String(value)]));
  const remainingTimeoutSeconds = Math.ceil(remainingMs / 1000);
  return { outcome: "pending", remainingTimeoutSeconds, reissue: [command, ...[...kept, ...carried, "--timeout", String(remainingTimeoutSeconds)].map(shellWord)].join(" ") };
}
