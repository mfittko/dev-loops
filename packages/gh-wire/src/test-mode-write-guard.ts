/**
 * Fail-closed test-mode guard for GitHub WRITE helpers.
 *
 * A GitHub write helper (issue/PR create/edit/close/comment/merge) must never
 * reach a live GitHub write path from a test. The real incident: an unstubbed
 * `bun run verify` drove a dedup test's followUpDraft through
 * applyFollowUpIssues -> ensureFollowUpIssue -> createIssue and FILED A REAL
 * ISSUE against the repo. The DI stub seam existed; the test simply did not
 * thread it, and nothing failed closed to stop the live write.
 *
 * This guard is TEST-MODE ONLY. In production (`NODE_ENV !== "test"`) it is a
 * no-op — it never changes production write behavior (non-goal: no production
 * behavior change; no general network sandbox). It only asserts, when a test is
 * running, that the write is stubbed by one of the two sanctioned seams:
 *
 * Test mode is derived from the EXECUTING PROCESS's own env (`process.env`),
 * never from the write-target `env` a caller passes in. A caller can build a
 * sparse `env` (e.g. `{ GH_TOKEN }` with no `NODE_ENV`) to shape the `gh`
 * child's environment; if that sparse env decided test mode, it could turn
 * the guard off from under a test simply by omitting `NODE_ENV`. Reading the
 * real process env instead makes that impossible: a caller-supplied env can
 * never disable the guard.
 *
 *   (a) In-process DI seam: the helper's `run`/`runChild` was replaced with a
 *       stub (e.g. `makeGhMock`), so it is no longer the live child-exec seam.
 *   (b) Process-boundary seam: a subprocess test installed a fake `gh` on PATH
 *       (`writeGhStub`) and attests it via `DEV_LOOPS_GH_STUB` in the child env.
 *
 * Anything else in test mode fails closed at the call site, before any network
 * call, with an actionable error naming both seams.
 */

import { runChild as liveRunChild } from "./run-child.ts";

/**
 * Env var a process-boundary gh stub sets to attest that `gh` itself is a stub
 * (set automatically by the `writeGhStub` test helper). The write guard consults
 * it only in test mode; the gh throttle skips pacing on it in any mode (ADR 0305).
 */
export const GH_STUB_ATTESTATION_ENV = "DEV_LOOPS_GH_STUB";

/**
 * True when `run` is the live child-exec seam — i.e. NO in-process DI stub was
 * injected. `null`/`undefined` (a helper with no run seam, e.g. the spawn-based
 * create-pr path) is treated as live too, so it fails closed rather than open.
 */
export function isLiveExecutor(run: unknown): boolean {
  return run == null || run === liveRunChild;
}

export const isLocalHost = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

/**
 * The same guard for the Octokit client, which sends reads and writes on one path: under a test, only a
 * local server or a stubbed `fetch` may receive a request. A gh stub attests nothing about HTTP.
 */
export function assertGithubRequestStubbedInTestMode(url: URL, stubbed: boolean): void {
  if (process.env.NODE_ENV !== "test" || stubbed || isLocalHost(url)) return;
  throw Object.assign(
    new Error(`A GitHub request to ${url.host} was made in test mode. Pass a local \`baseUrl\` or a stubbed \`fetch\` to createGitHubClient.`),
    { code: "GH_REQUEST_UNSTUBBED_IN_TEST" },
  );
}

/**
 * Assert a GitHub write is stubbed when running under a test. No-op unless the
 * EXECUTING PROCESS is in test mode (`processEnv.NODE_ENV === "test"`) — never
 * decided by the caller-supplied write-target `env`, so a sparse `env` (e.g.
 * missing `NODE_ENV`) cannot bypass the guard. Throws (code
 * `GH_WRITE_UNSTUBBED_IN_TEST`) when the write would reach the live path with
 * neither sanctioned stub seam present.
 *
 * @param run - the helper's `run`/`runChild` seam (omit for spawn-only
 *   helpers with no in-process seam).
 * @param op - human-readable op name, e.g. `"issue create"`.
 * @param [opts]
 *   `env` is the write-target env (consulted only for the stub attestation);
 *   `processEnv` (defaults to `process.env`, injectable for tests) is the
 *   real executing process's env and is the sole source of test-mode.
 */
export function assertGithubWriteStubbedInTestMode(run: unknown, op: string, { env = process.env, processEnv = process.env }: { env?: NodeJS.ProcessEnv; processEnv?: NodeJS.ProcessEnv } = {}): void {
  if (processEnv?.NODE_ENV !== "test") return; // production / non-test: never guards
  if (!isLiveExecutor(run)) return; // (a) in-process DI stub injected
  if (processEnv?.[GH_STUB_ATTESTATION_ENV] || env?.[GH_STUB_ATTESTATION_ENV]) return; // (b) process-boundary gh stub
  throw Object.assign(
    new Error(
      `GitHub write helper "${op}" was called in test mode without an injected stub — ` +
        `refusing to reach a live GitHub write path (a test must never mutate the real repo). ` +
        `Inject the in-process DI seam (pass { run } / { runChild }, e.g. makeGhMock) or stub gh ` +
        `at the process boundary (writeGhStub, which sets ${GH_STUB_ATTESTATION_ENV}). See issue 2216.`,
    ),
    { code: "GH_WRITE_UNSTUBBED_IN_TEST" },
  );
}
