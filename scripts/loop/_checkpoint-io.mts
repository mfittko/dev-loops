import { readFile } from "node:fs/promises";
import { parseJsonText } from "../_core-helpers.mts";
import {
  buildCheckpointFilePath,
  buildDefaultCheckpointDir,
} from "./_checkpoint-paths.mts";

async function readCheckpointFile(filePath: string, failSilently: boolean) {
  try {
    const text = await readFile(filePath, "utf8");
    return { checkpoint: parseJsonText(text), filePath };
  } catch (error: any) {
    if ((error && error.code === "ENOENT") || failSilently) {
      return { checkpoint: null, filePath: null };
    }
    throw new Error(`Failed to read checkpoint '${filePath}': ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function readExistingCheckpoint(repo: string, pr: number | string, { checkpointDir, failSilently = false }: { checkpointDir?: string; failSilently?: boolean } = {}) {
  const normalizedRepo = typeof repo === "string" ? repo.trim().toLowerCase() : repo;
  const dir = checkpointDir ?? buildDefaultCheckpointDir(normalizedRepo, pr);
  return readCheckpointFile(buildCheckpointFilePath(dir), failSilently);
}
