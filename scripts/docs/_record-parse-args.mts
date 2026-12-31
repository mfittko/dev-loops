// Preload for lint-command-usage.mjs: records the option names of each node:util parseArgs call.
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import util from "node:util";

const { parseArgs } = util;
util.parseArgs = (config) => {
  // cast: lint-command-usage sets PARSE_ARGS_LOG on every child that preloads this file.
  appendFileSync(process.env.PARSE_ARGS_LOG!, Object.keys(config?.options ?? {}).map((name) => `${name}\n`).join(""));
  return parseArgs(config);
};
syncBuiltinESMExports();
