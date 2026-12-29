// The viewer's address, defaults, repository option and port listeners. A leaf: the lifecycle
// manager (loaded by the Pi extension) and the viewer server both use it.
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { parseRepoSlugParts } from "@dev-loops/core/github/repo-slug";
import { USAGE } from "./constants.mts";

const execFile = promisify(execFileCallback);

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4311;

export function parseInspectRunViewerCliError(message) {
  return Object.assign(new Error(message), { usage: USAGE });
}

export function normalizeCliRepoOption(rawRepo) {
  const repo = typeof rawRepo === "string" ? rawRepo.trim() : "";
  if (repo.length === 0) {
    throw parseInspectRunViewerCliError("target.repo is required");
  }
  try {
    parseRepoSlugParts(repo, { errorMessage: "target.repo must match <owner/name>" });
  } catch (error) {
    throw parseInspectRunViewerCliError(error instanceof Error ? error.message : String(error));
  }
  return repo;
}

export function formatInspectRunViewerUrl(host, port) {
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return new URL(`http://${formattedHost}:${port}`).toString().replace(/\/$/, "");
}

function isLsofNoListenerResult(error) {
  if (!error || error.code !== 1) {
    return false;
  }

  const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
  return stderr.length === 0;
}

export function isMissingLsofError(error) {
  return error?.code === "ENOENT"
    && (error?.path === "lsof" || /(^|\b)lsof(\b|$)/i.test(String(error?.message ?? "")));
}

export async function listListeningPidsForPort(port, { execFileImpl = execFile } = {}) {
  try {
    const { stdout } = await execFileImpl("lsof", [`-tiTCP:${port}`, "-sTCP:LISTEN"]);
    return stdout
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch (error) {
    if (isLsofNoListenerResult(error)) {
      return [];
    }
    throw error;
  }
}
