// The recorded answers of the settings loader: built-in settings, refused loads, keys in a layer
// that does not permit them, the harness settings and hand-built angle entries.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { loadCommentTrustConfig } from "../../../scripts/github/_comment-trust-config.mts";
import { computeAdrTripwire } from "../../../scripts/loop/_adr-tripwire.mts";
import { readCheckoutValidation } from "../../../scripts/loop/resolve-validation.mts";
import { BUILT_IN_DEFAULTS, findAngleEntry, loadDevLoopConfig, resolveHarnessSettings } from "../src/config/config.mts";
import { loadStateColumnMap } from "../src/projects/board-columns.mts";
import { readDevloopsSettings, resolveSettings } from "../src/projects/resolve-project.mts";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

/** Loads a repository that holds `files`; a value of null makes the path a directory, which no read accepts. */
async function load(files = {}, { extensionDefaults } = {}) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "config-families-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(repoRoot, name);
      await mkdir(content === null ? file : path.dirname(file), { recursive: true });
      if (content !== null) await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
    }
    const result = await loadDevLoopConfig({ repoRoot, ...(extensionDefaults ? { extensionDefaultsBasePath: path.join(repoRoot, extensionDefaults) } : {}) });
    const stable = (v) => JSON.parse(JSON.stringify(v).replaceAll(repoRoot, "<repo>").replaceAll(VERSION, "<v>"));
    return { config: result.config, errors: stable(result.errors), warnings: stable(result.warnings) };
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("the built-in settings", () => {
  assert.deepEqual(BUILT_IN_DEFAULTS, {
    version: 1,
    strategy: "local-first",
    inputSource: "tracker",
    models: {},
    refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 5, lowSignal: { enabled: false, roundThreshold: 3, maxComments: 2 } },
    gates: {},
    autonomy: { stopAt: ["merge"], humanMergeOnly: false },
    approval: { enabled: false, candidatesFrom: [], assignees: [] },
    workflow: {
      asyncStartMode: "required", requireRetrospective: false, requireDraftFirst: false, devModeDefault: false,
      stallDetection: { enabled: true, thresholdMinutes: 5, laneThresholdMinutes: 120 },
      labelAllowlist: ["prio:0", "prio:1", "prio:2", "prio:3", "gate:full", "bug", "enhancement", "documentation", "workflow", "v2-input", "deslag:superseded", "deslag:rescope", "refine:discuss", "rfc:draft", "rfc:proposed", "rfc:submitted", "rfc:approved"],
    },
    localImplementation: { lightMode: { enabled: false, maxFiles: 3, maxLines: 200, maxCopilotRounds: 1 }, issueless: false },
    queue: { maxParallel: 3, reDispatchMaxRetries: 1, ghMinIntervalMs: 500 },
    tracker: { provider: "github" },
    internalPathPatterns: ["^scripts/", "^docs/", "^skills/docs/", "^\\.pi/", "^\\.github/", "^test/"],
    worktree: { entries: [] },
  });
});

const dropped = (file, keys, hint = " Fix or remove the offending key(s) to restore this config layer.") =>
  `${file}: config layer rejected by schema — the whole layer was dropped, so this layer's overrides are not applied (previously merged layers remain in effect). Offending key(s): ${keys}.${hint}`;
const unreadable = (layer, file, name, message) => ({ layer, path: `<repo>/${file}`, message: `${name}: ${message}` });

const REFUSED = [
  ["unreadable .devloops", { ".devloops": null }, [unreadable("devloops", ".devloops", ".devloops", "Cannot read config file: EISDIR: illegal operation on a directory, read")]],
  ["empty .devloops", { ".devloops": "" }, [unreadable("devloops", ".devloops", ".devloops", "Config file is empty")]],
  ["invalid YAML", { ".devloops": "gates: [" }, [unreadable("devloops", ".devloops", ".devloops", 'Invalid config file (tried YAML and JSON): JSON Parse error: Unexpected identifier "gates"')]],
  ["invalid JSON defaults", { ".pi/dev-loop/defaults.json": "{" }, [unreadable("defaults", ".pi/dev-loop/defaults.json", "defaults.json", "Invalid JSON in config file: JSON Parse error: Expected '}'")]],
  ["no object", { ".devloops": "- a" }, [unreadable("devloops", ".devloops", ".devloops", "Config file must be an object")]],
  [
    "unknown, renamed, removed and raw keys",
    { ".devloops": { version: 1, nope: 1, queue: { board: {} }, refinement: { requireCopilotConvergenceAtLatestHead: true }, gates: { draft: { mandatoryAngles: [] } } } },
    [{
      ...unreadable("devloops", ".devloops", ".devloops", 'Schema validation failed: refinement: Unrecognized key: "requireCopilotConvergenceAtLatestHead"; gates.draft: Unrecognized key: "mandatoryAngles"; queue: Unrecognized key: "board"; : Unrecognized key: "nope". Unknown key(s) refinement.requireCopilotConvergenceAtLatestHead, gates.draft.mandatoryAngles, queue.board, nope are not recognized by the running dev-loops <v>. nope need a newer dev-loops than <v>. queue.board was renamed to tracker.board in dev-loops 1.0.0; move the value to tracker.board. refinement.requireCopilotConvergenceAtLatestHead was removed; delete it, because converged-once is the only rule. gates.draft.mandatoryAngles use a removed shape. Migrate raw gates.<gate>.mandatoryAngles/excludeAngles to the canonical angle-entry shape (gates.<gate>.angles with { name, mandatory: true } / { name, enabled: false }).'),
      unknownKeys: ["refinement.requireCopilotConvergenceAtLatestHead", "gates.draft.mandatoryAngles", "queue.board", "nope"],
      unknownKeysOnly: true,
    }],
    [dropped(".devloops", "refinement.requireCopilotConvergenceAtLatestHead, gates.draft.mandatoryAngles, queue.board, nope", " Migrate raw gates.<gate>.mandatoryAngles/excludeAngles to the canonical angle-entry shape (gates.<gate>.angles with { name, mandatory: true } / { name, enabled: false }).")],
  ],
  [
    "invalid values",
    { ".devloops": { version: 2, strategy: "x", extraTools: { judge: ["mcp__a"], docs: ["mcp__a"] }, classify: { extensions: { code: ["x"] } }, queue: { statusColumns: { nope: "a" }, stateColumnMap: { a: "nope" } }, gates: { draft: { angles: [{ name: "a", kinds: ["nope"], scope: "x" }] }, size: { absoluteHardLoc: -1 } } } },
    [{
      ...unreadable("devloops", ".devloops", ".devloops", `Schema validation failed: version: Invalid input: expected 1; strategy: Invalid option: expected one of "local-first"|"tracker-first"; extraTools.judge: role "judge" is hook-guarded and cannot take extra tools; extraTools.docs: role "docs" does not support extraTools; gates.draft.angles.0.scope: Invalid option: expected one of "full"|"changed-files"|"docs-only"; gates.draft.angles.0.kinds.0: Invalid option: expected one of "code"|"docs"|"config"|"test"|"ci"|"asset"|"unknown"; gates.size.absoluteHardLoc: Too small: expected number to be >0; queue.statusColumns: Unrecognized key: "nope"; queue.stateColumnMap.a: Invalid option: expected one of "next_up"|"in_progress"|"ready_for_review"|"done"; classify.extensions.code.0: extension must start with '.' and contain no whitespace, '/', '\\' or further '.'. Unknown key(s) queue.statusColumns.nope are not recognized by the running dev-loops <v>. queue.statusColumns.nope need a newer dev-loops than <v>.`),
      unknownKeys: ["queue.statusColumns.nope"],
    }],
    [dropped(".devloops", "version, strategy, extraTools.judge, extraTools.docs, gates.draft.angles.0.scope, gates.draft.angles.0.kinds.0, gates.size.absoluteHardLoc, queue.statusColumns.nope, queue.stateColumnMap.a, classify.extensions.code.0")],
  ],
];

for (const [name, files, errors, warnings = []] of REFUSED) {
  test(`refused load: ${name}`, async () => {
    const result = await load(files);
    assert.deepEqual(result.errors, errors);
    assert.deepEqual(result.warnings, warnings);
    assert.deepEqual(result.config, (await load()).config);
  });
}

test("refused load: a dropped defaults layer keeps the .devloops layer", async () => {
  const result = await load({ ".pi/dev-loop/defaults.json": { version: 1, nope: true }, ".devloops": { version: 1, autonomy: { humanMergeOnly: true } } });
  assert.deepEqual(result.errors.map((e) => [e.layer, e.unknownKeys]), [["defaults", ["nope"]]]);
  assert.deepEqual(result.config, (await load({ ".devloops": { version: 1, autonomy: { humanMergeOnly: true } } })).config);
});

test("refused load: a merged result that fails keeps the merged layers without schema defaults", async () => {
  const result = await load({ ".devloops": { version: 1, models: { roleTiers: { developer: "nope" } }, extraToolsGuidance: { mcp__a: "text" } } });
  assert.deepEqual(result.errors, [{
    layer: "merged",
    path: "<merged>",
    message: 'Config validation failed: models.roleTiers.developer: unknown model tier alias "nope" — define it under models.tiers or models.harnesses.codex.tiers, use a built-in alias (low, high), or "inherit"; extraToolsGuidance.mcp__a: extraToolsGuidance key "mcp__a" matches no extraTools entry',
  }]);
  assert.deepEqual(result.config.models, { roleTiers: { developer: "nope" } });
  // The schema would add `blockCleanOnFindingSeverities`; the shipped draft gate does not set it.
  assert.equal(result.config.gates.draft.blockCleanOnFindingSeverities, undefined);
});

// Each key that only `.devloops` permits: what a valid and an invalid value give in a lower layer.
// The loader drops `changelog` there. It merges the other keys, and their readers read `.devloops` alone.
const RESTRICTED = [
  ["priorities", { P0: "urgent" }, { P0: "urgent" }, { P9: "x" }, /priorities: Unrecognized key: "P9"/],
  ["decisions", { triggerPaths: ["db/**"] }, { triggerPaths: ["db/**"] }, { triggerPaths: "db" }, /decisions\.triggerPaths: Invalid input/],
  ["trust", { githubActionsBot: false }, { githubActionsBot: false }, { githubActionsBot: "no" }, /trust\.githubActionsBot: Invalid input/],
  ["validation", { mode: "local" }, { mode: "local" }, { mode: "nope" }, /validation\.mode: Invalid option/],
  ["changelog", { required: true }, undefined, { required: "yes" }, null],
];

for (const [key, valid, kept, invalid, refusal] of RESTRICTED) {
  test(`${key} in a layer that does not permit it`, async () => {
    for (const [file, options] of [[".pi/dev-loop/defaults.json", {}], ["ext.json", { extensionDefaults: "ext" }]]) {
      const good = await load({ [file]: { version: 1, [key]: valid } }, options);
      assert.deepEqual([good.config[key], good.errors], [kept, []]);
      const bad = await load({ [file]: { version: 1, [key]: invalid } }, options);
      assert.equal(bad.config[key], undefined);
      assert.equal(bad.errors.length, refusal ? 1 : 0);
      if (refusal) assert.match(bad.errors[0].message, refusal);
    }
  });
}

/** Runs `check(repoRoot, loaded)` in a repository whose only settings file is the lower layer `defaults.json`. */
async function inLowerLayer(settings, check) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "config-families-"));
  try {
    await mkdir(path.join(repoRoot, ".pi/dev-loop"), { recursive: true });
    await writeFile(path.join(repoRoot, ".pi/dev-loop/defaults.json"), JSON.stringify({ version: 1, ...settings }));
    await check(repoRoot, await loadDevLoopConfig({ repoRoot }));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("the readers of the restricted keys ignore a lower layer", async () => {
  const settings = { priorities: { P0: "urgent" }, validation: { mode: "local" }, decisions: { triggerPaths: ["db/**"] }, trust: { githubActionsBot: false } };
  await inLowerLayer(settings, async (repoRoot) => {
    assert.equal(readDevloopsSettings(repoRoot).priorities, undefined);
    assert.deepEqual(readCheckoutValidation(repoRoot), { validation: { mode: "ci-only", fullCommand: null, paths: [] } });

    const tripwire = (file) => computeAdrTripwire({ nameStatusOutput: "M\tdb/x.sql", headContents: { [file]: JSON.stringify(settings) } }).triggers.map((t) => t.type);
    assert.deepEqual(tripwire(".devloops"), ["adr-trigger-path"]);
    assert.deepEqual(tripwire(".pi/dev-loop/defaults.json"), []);

    // The default branch holds the lower layer alone; its trust block is not applied.
    const git = (args) => (args[0] === "ls-tree" && args.at(-1) === ".pi/dev-loop/defaults.json" ? args.at(-1) : args[0] === "show" ? JSON.stringify(settings) : "");
    assert.deepEqual(loadCommentTrustConfig({ repoRoot, defaultBranch: "main", git }), {});

    // The loader reads a bare JSON file with a duplicate key; the queue reader reads it the same way.
    await writeFile(path.join(repoRoot, ".devloops"), '{"queue":{},"queue":{"archiveOlderThanDays":3}}');
    assert.deepEqual(readDevloopsSettings(repoRoot).settings, { archiveOlderThanDays: 3 });
  });
});

// The loader merges these nested keys; their readers read `.devloops` alone.
const NESTED = [
  ["queue.statusColumns", { queue: { statusColumns: { next_up: "Later" } } }, (config) => config.queue.statusColumns, { next_up: "Later" },
    (repoRoot) => assert.equal(loadStateColumnMap(repoRoot).columnNames.next_up, "Next Up")],
  ["tracker.board", { tracker: { board: { number: 7 } } }, (config) => config.tracker.board, { number: 7 },
    (repoRoot) => assert.equal(resolveSettings(repoRoot), null)],
  ["queue.archiveOlderThanDays", { queue: { archiveOlderThanDays: 3 } }, (config) => config.queue.archiveOlderThanDays, 3,
    (repoRoot) => assert.equal(resolveSettings(repoRoot), null)],
];

for (const [key, settings, merged, value, read] of NESTED) {
  test(`${key} in a lower layer is merged and its reader ignores it`, async () => {
    await inLowerLayer(settings, (repoRoot, result) => {
      assert.deepEqual([merged(result.config), result.errors], [value, []]);
      read(repoRoot);
    });
  });
}

test("each harness has one form of model settings", () => {
  const codex = { conductor: { model: "c" }, roles: { developer: { reasoningEffort: "low" } } };
  const config = { models: { conductor: " s ", roles: { developer: "d", docs: " " }, tiers: { low: { claude: null }, high: { pi: "p" } }, harnesses: { codex } } };
  assert.deepEqual(resolveHarnessSettings(config, "claude"), { conductor: { model: "s" }, roles: { developer: { model: "d" } }, tiers: { low: { model: null }, high: {} } });
  assert.deepEqual(resolveHarnessSettings(config, "pi"), { conductor: { model: "s" }, roles: { developer: { model: "d" } }, tiers: { low: {}, high: { model: "p" } } });
  assert.deepEqual(resolveHarnessSettings(config, "codex"), { ...codex, tiers: {} });
});

test("a hand-built angle entry keeps only its usable fields", () => {
  const entry = { name: " a ", mandatory: true, enabled: false, persona: " p ", prompt: "x", model: " m ", tier: " t ", readsPrBody: true, scope: " docs-only ", categories: [" C ", "", 1], kinds: ["code"], "developer-checklist": ["A1: x", ""], other: 1 };
  const junk = { name: "b", mandatory: "yes", enabled: true, persona: " ", prompt: "", model: 1, tier: "", readsPrBody: 1, scope: "all", categories: "C", kinds: [], "developer-checklist": [1] };
  const config = { gates: { draft: { angles: [entry, junk, " c ", "", null, [], { name: " " }] } } };
  assert.deepEqual(["a", "b", "c", " "].map((name) => findAngleEntry(config, name)), [
    { name: "a", mandatory: true, enabled: false, persona: "p", prompt: "x", model: "m", tier: "t", readsPrBody: true, scope: "docs-only", categories: ["C"], kinds: ["code"], "developer-checklist": ["A1: x"] },
    { name: "b" },
    { name: "c" },
    null,
  ]);
});
