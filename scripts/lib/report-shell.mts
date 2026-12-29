/** The runner values of a command whose operation writes a text report and returns its own exit code. */
import { parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS } from "./jq-output.mts";

export const REPORT_SHELL = {
  parse: (argv) => parseCommandArgs(argv, { help: COMMAND_OPTIONS.help }, null),
  render: ({ text }) => text,
  exitCode: ({ code }) => code,
};

/** Run `operation` with a sink and return its exit code with the text it wrote. */
export async function collectReport(operation) {
  let text = "";
  const code = await operation({ write: (chunk) => { text += chunk; } });
  return { code, text };
}
