import { readFile } from "node:fs/promises";
import { parseJsonText } from "../_core-helpers.mjs";
import {
  buildCheckpointFilePath,
  buildDefaultCheckpointDir,
} from "./_checkpoint-paths.mjs";

async function readCheckpointFile(filePath, failSilently) {
  try {
    const text = await readFile(filePath, "utf8");
    return { checkpoint: parseJsonText(text), filePath };
  } catch (error) {
    if ((error && error.code === "ENOENT") || failSilently) {
      return { checkpoint: null, filePath: null };
    }
    throw new Error(`Failed to read checkpoint '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function readExistingCheckpoint(repo, pr, { checkpointDir, failSilently = false } = {}) {
  const normalizedRepo = typeof repo === "string" ? repo.trim().toLowerCase() : repo;
  const dir = checkpointDir ?? buildDefaultCheckpointDir(normalizedRepo, pr);
  return readCheckpointFile(buildCheckpointFilePath(dir), failSilently);
}
