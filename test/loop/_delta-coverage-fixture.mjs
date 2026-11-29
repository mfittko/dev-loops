import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";
import { initGitFixture } from "../_helpers.mjs";

const coverageRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delta-pulled-")));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "pipe"] }).trim();
initGitFixture(coverageRepo, { branch: "issue-1" });
export const A = git(coverageRepo, "rev-parse", "HEAD");
git(coverageRepo, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "candidate");
export const B = git(coverageRepo, "rev-parse", "HEAD");
