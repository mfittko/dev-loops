import { execFileSync } from "node:child_process";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";

/** Fetch `origin/<branch>` so the read sees the current default branch, not a stale local ref. */
export function defaultFetchOrigin(branch: string, { repoRoot }: { repoRoot: string }, exec: typeof execFileSync = execFileSync) {
  exec("git", ["fetch", "origin", "--", branch], {
    cwd: repoRoot,
    stdio: ["ignore", "ignore", "ignore"],
    timeout: 30000,
    killSignal: "SIGKILL",
    env: { ...gitEnvNoDirOverrides(), GIT_TERMINAL_PROMPT: "0" },
  });
}
