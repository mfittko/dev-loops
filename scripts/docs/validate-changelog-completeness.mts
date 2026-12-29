#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { main } from "../lib/changelog-completeness.mts";

/* istanbul ignore if */
if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = await main({
      root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."),
    });
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
