/** The runner values of a command whose operation writes a text report and returns its own exit code. */
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, type OutputOptions, type Sink } from "./jq-output.mts";

export interface Report {
  code: number;
  text: string;
}

export const REPORT_SHELL = {
  parse: (argv: string[]) => parseCommandArgs<OutputOptions>(argv, { help: COMMAND_OPTIONS.help }, null),
  render: ({ text }: Report) => text,
  exitCode: ({ code }: Report) => code,
};

/** Run `operation` with a sink and return its exit code with the text it wrote. */
export async function collectReport(operation: (out: Sink) => number | Promise<number>): Promise<Report> {
  let text = "";
  const code = await operation({ write: (chunk) => { text += chunk; } });
  return { code, text };
}
