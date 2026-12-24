import { isDirectCliRun } from "@dev-loops/core/cli/helpers";

export {
  DEFAULT_OUTPUT_LIMIT,
  appendBashExitOneRecord,
  formatBashExitOneRecord,
  normalizeBashExitOneRecord,
  parseCliArgs,
  readRecordFromStdin,
  runCli,
  truncateText,
} from "@dev-loops/core/bash-exit-one";

import { runCli } from "@dev-loops/core/bash-exit-one";

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
