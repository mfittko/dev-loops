import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";

export { gitEnvNoDirOverrides };

export function resolveRepoRoot(cwd: string, { gitCommand = "git" }: { gitCommand?: string } = {}): string {
  // A checkout root is already authoritative and needs no `git rev-parse`.
  // `.devloops` also identifies the synthetic repo roots used by hermetic
  // callers/tests, where spawning Git can only fail and adds avoidable fan-out.
  if (existsSync(path.join(cwd, ".git")) || existsSync(path.join(cwd, ".devloops"))) {
    return cwd;
  }
  try {
    return execFileSync(gitCommand, ["rev-parse", "--show-toplevel"], { // spawn-timeout:allow local rev-parse, no network or prompt
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides(),
    }).trim() || cwd;
  } catch {
    // git failed or cwd is not inside a git repo (or git is unavailable) -> fall back to cwd.
    return cwd;
  }
}
