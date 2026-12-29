#!/usr/bin/env node
// Generate schemas/dev-loop-config.schema.json from the authoritative zod
// validator (FileConfigSchema in @dev-loops/core/config).
//
// The JSON schema file is a derived artifact: every config layer the loader
// reads (shipped extension-defaults, repo .pi/dev-loop/defaults.*, consumer
// .devloops) is validated with
// FileConfigSchema (see applyLayer in packages/core/src/config/config.mts),
// so the JSON schema is extracted from that schema rather than maintained by
// hand. Cross-field refinements (roleTiers alias checks, per-action step
// requirements, regex validity) are not representable in JSON Schema and are
// enforced only by the zod loader.
//
// Usage:
//   node scripts/generate-config-schema.mjs           # rewrite the schema file
//   node scripts/generate-config-schema.mjs --check   # exit 1 if the file is stale

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { FileConfigSchema } from "@dev-loops/core/config";
import { isDirectCliRun } from "./_core-helpers.mts";

const SCHEMA_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "schemas",
  "dev-loop-config.schema.json"
);

/**
 * zod emits the JS safe-integer range as explicit numeric bounds on every
 * `.int()` field. Those bounds are a JS runtime artifact, not a config
 * constraint an author needs to see — drop exactly them and nothing else.
 */
function stripSafeIntegerBounds(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) stripSafeIntegerBounds(item);
    return;
  }
  if (node === null || typeof node !== "object") return;
  // cast: the checks above leave a non-null object that is no array.
  const obj = (node) as Record<string, unknown>;
  if (obj.maximum === Number.MAX_SAFE_INTEGER) delete obj.maximum;
  if (obj.minimum === -Number.MAX_SAFE_INTEGER) delete obj.minimum;
  for (const value of Object.values(obj)) stripSafeIntegerBounds(value);
}

/**
 * `gates.<gate>.angles[]` accepts a bare string (sugar for `{ name }`) via a
 * `z.preprocess` string→object coercion — an opaque JS function `z.toJSONSchema`
 * cannot express, so it silently emits ONLY the post-preprocess object shape,
 * rejecting exactly the bare-string form the zod loader (and every shipped
 * `.devloops`/extension-defaults.yaml angles list) actually accepts. Patch each
 * gate's `angles[]` item schema to accept EITHER form.
 */
function restoreBareStringAngleSugar(schema: Record<string, unknown>): void {
  // cast: a JSON schema document; each step of the path is optional.
  const gates = (schema as any)?.properties?.gates?.properties;
  if (!gates) return;
  for (const gate of ["draft", "preApproval", "spike"]) {
    const anglesProp = gates[gate]?.properties?.angles;
    if (!anglesProp || !anglesProp.items || anglesProp.items.oneOf) continue;
    anglesProp.items = { oneOf: [{ type: "string", minLength: 1 }, anglesProp.items] };
  }
}

/**
 * Build the JSON schema document from the zod file-level validator.
 */
export function generateConfigJsonSchema(): Record<string, unknown> {
  const generated = z.toJSONSchema(FileConfigSchema, {
    target: "draft-2020-12",
    io: "input",
    // Cast: zod does not know "defs" and writes the shared parts inline, as for "inline".
    // Issue #4757 holds this defect. comment-discipline:allow
    reused: "defs" as "inline",
  });
  stripSafeIntegerBounds(generated);
  restoreBareStringAngleSugar(generated);

  const { $schema, ...body } = generated;
  return {
    $schema,
    $id: "https://github.com/mfittko/dev-loops/schemas/dev-loop-config.schema.json",
    title: "dev-loops config",
    description:
      "GENERATED FILE — do not edit by hand; regenerate with `node scripts/generate-config-schema.mts`. " +
      "Extracted from FileConfigSchema in packages/core/src/config/config.mts, the validator the loader " +
      "applies to every config file layer: the shipped defaults in packages/core/src/config/extension-defaults.yaml, " +
      "the repo-local .pi/dev-loop/defaults.* layer, and consumer .devloops (.yaml/.yml/.json). The zod loader remains authoritative: cross-field " +
      "refinements (models.roleTiers alias resolution, uiReview step per-action requirements, regex validity) " +
      "are enforced there and cannot be expressed in JSON Schema.",
    ...body,
  };
}

export function renderConfigJsonSchema(): string {
  return `${JSON.stringify(generateConfigJsonSchema(), null, 2)}\n`;
}

const USAGE = "Usage: node scripts/generate-config-schema.mjs [--check] [--help]";

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
    return;
  }
  // A mistyped flag must not fall through to the rewrite path.
  const unknown = args.find((arg) => arg !== "--check");
  if (unknown !== undefined) {
    console.error(`Unknown argument: ${unknown}\n${USAGE}`);
    process.exit(1);
  }
  const rendered = renderConfigJsonSchema();
  const relative = path.relative(process.cwd(), SCHEMA_PATH);

  if (args.includes("--check")) {
    let existing: string | null = null;
    try {
      existing = await readFile(SCHEMA_PATH, "utf8");
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (existing !== rendered) {
      console.error(
        `${relative} is stale — regenerate with \`node scripts/generate-config-schema.mts\``
      );
      process.exit(1);
    }
    console.log(`${relative} is up to date`);
    return;
  }

  await writeFile(SCHEMA_PATH, rendered, "utf8");
  console.log(`wrote ${relative}`);
}

if (isDirectCliRun(import.meta.url)) {
  await main();
}
