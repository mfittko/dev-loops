import { isDirectCliRun } from "@dev-loops/core/cli/helpers";

export {
  applyManifestPatch,
  buildPhasePaths,
  createDefaultPhaseIndex,
  createDefaultPhaseManifest,
  ensurePhaseFiles,
  normalizePhaseName,
  parseCliArgs,
  readJsonIfExists,
  runCli,
  uniqueSortedStrings,
  upsertPhaseIndex,
  writeJson,
} from "@dev-loops/core/loop/phase-files";

import { runCli } from "@dev-loops/core/loop/phase-files";

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
