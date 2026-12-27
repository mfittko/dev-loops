// Shared helpers of the runtime probes for issue 2996. Probes are run by hand and are no part of the controller.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

export const repoRoot = path.resolve(import.meta.dirname, "../../..");

export function options(): { claude?: string; work?: string; source?: string; ci?: boolean; minutes?: string; released?: string } {
  return parseArgs({
    options: {
      claude: { type: "string" },
      work: { type: "string" },
      source: { type: "string" },
      released: { type: "string" },
      minutes: { type: "string" },
      ci: { type: "boolean" },
    },
  }).values;
}

/** A new disposable folder below `--work`, by default `tmp/probes` of this checkout. */
export function scratch(name: string, work = path.join(repoRoot, "tmp/probes")): string {
  mkdirSync(work, { recursive: true });
  return realpathSync(mkdtempSync(path.join(work, `${name}-`)));
}

export function run(command: string, args: string[], extra: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 120_000, ...extra });
  return { exit: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? String(result.error ?? "") };
}

export function must(command: string, args: string[], extra: Parameters<typeof run>[2] = {}): string {
  const result = run(command, args, extra);
  if (result.exit !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** `--claude` has no default, so no probe starts a harness that the operator did not name. */
export function claudePath(value: string | undefined): string {
  if (!value || !existsSync(value)) throw new Error("name the Claude Code binary: --claude <path>");
  return path.resolve(value);
}

/** Runs claude in its own process group, as the controller would. `pid` is also the group id. */
export async function claude(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, minutes: number) {
  const child = spawn(bin, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`cannot start ${bin}`);
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.resume();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    process.kill(-pid, "SIGKILL"); // the group that this probe started
  }, minutes * 60_000);
  const exit = await new Promise<number | null>((resolve) => child.on("close", resolve));
  clearTimeout(timer);
  return { pid, exit, stdout, timedOut };
}

export function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

export function script(file: string, content: string): string {
  writeFileSync(file, content, { mode: 0o755 });
  return file;
}

/** Prints versions and one line per claim. Exit 1 when a claim fails. */
export function report(probe: string, versions: Record<string, string>, claims: [string, boolean, string?][]): void {
  const all = { node: process.version, os: `${process.platform} ${os.release()} ${process.arch}`, ...versions };
  console.log(`${probe} ${Object.entries(all).map(([name, value]) => `${name}=${value}`).join(" | ")}`);
  for (const [claim, pass, detail] of claims) console.log(`${pass ? "PASS" : "FAIL"} ${claim}${detail ? ` (${detail})` : ""}`);
  const failed = claims.filter(([, pass]) => !pass).length;
  console.log(`${probe}: ${claims.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
