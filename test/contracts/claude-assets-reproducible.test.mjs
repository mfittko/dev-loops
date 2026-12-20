import assert from "node:assert/strict";
import { test } from "bun:test";
import os from "node:os";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectGeneratedAssets, checkAssets, writeAssets } from "../../scripts/claude/generate-claude-assets.mjs";
import { rewriteCliInvocation, stripPiOnlyBlocks, transformSkill } from "../../packages/core/src/claude/asset-generation.mjs";
import { decideBashGate } from "../../packages/core/src/claude/hook-decisions.mjs";
import { PI_POLICY_HOOK_COMPLIANT_FORMS } from "../../extension/readonly-role-gate.ts";

// #772: the committed .claude tree must be byte-reproducible from the canonical sources.
// If a source agent/skill changes, the generator must be re-run and the result committed.

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

// This is a doc substring, not an env-var read. Keep it split for the lexical env-var contract test.
const piSubagentEnvPrefix = "PI_" + "SUBAGENT_";
const piOnlyTokens = ["extension/index.ts", "pi-subagents", piSubagentEnvPrefix];
// Maximum literal occurrences per mirror, seeded from origin/main. Do not
// increase these for new Pi-runtime-only prose; mark it in the source instead.
const piOnlyTokenLimits = {
  ".claude/skills/docs/copilot-loop-operations.md": { [piSubagentEnvPrefix]: 1 },
  ".claude/skills/docs/cross-harness-regression-contract.md": { "pi-subagents": 10, [piSubagentEnvPrefix]: 5 },
  ".claude/skills/docs/gate-coordinator-contract.md": { "pi-subagents": 1 },
  ".claude/skills/docs/gate-coordinator-fanout-contract.md": { "extension/index.ts": 1, "pi-subagents": 1 },
};

// A tripwire, not a prose classifier: count-neutral edits and unlisted tokens are not caught.
function exceedsPiOnlyTokenLimit({ target, content }, token, limits) {
  return content.split(token).length - 1 > (limits[target]?.[token] ?? 0);
}

function assertPiOnlyProjection(source, generated) {
  const markers = source.match(/<!-- \/?pi-only -->/g) ?? [];
  assert.ok(markers.length > 0, "source must retain its Pi-only scope");
  assert.equal(markers.length % 2, 0, "Pi-only markers must be paired");
  for (let i = 0; i < markers.length; i += 2) {
    assert.deepEqual(markers.slice(i, i + 2), ["<!-- pi-only -->", "<!-- /pi-only -->"]);
  }
  assert.doesNotMatch(generated, /<!-- \/?pi-only -->/);
  for (const [, block] of source.matchAll(/<!-- pi-only -->([\s\S]*?)<!-- \/pi-only -->/g)) {
    assert.ok(block.trim(), "Pi-only blocks must not be empty");
    assert.equal(generated.includes(block.trim()), false, "Pi-only block content must be omitted");
  }
}

test("no generated hook asset holds a key of the Pi-only compliant forms", () => {
  const hookAssets = collectGeneratedAssets({ repoRoot }).filter((a) => a.target.startsWith(".claude/hooks/"));
  assert.ok(hookAssets.length > 0);
  for (const key of Object.keys(PI_POLICY_HOOK_COMPLIANT_FORMS)) {
    for (const asset of hookAssets) assert.ok(!asset.content.includes(key), `${asset.target} holds ${key}`);
  }
});

test("shared docs + dev-loop templates are bundled so generated skill links resolve (#816)", () => {
  // The generated skills reference `../docs/<contract>.md` and `../dev-loop/templates/<t>.md`;
  // these resolve only if the shared content is bundled under .claude/skills/.
  const assets = collectGeneratedAssets({ repoRoot });
  const targets = new Set(assets.map((a) => a.target));
  // A representative `../docs/` link target (from .claude/skills/dev-loop/SKILL.md).
  assert.ok(targets.has(".claude/skills/docs/public-dev-loop-contract.md"), "shared contract doc must be bundled");
  // A representative `../dev-loop/templates/` link target.
  assert.ok(targets.has(".claude/skills/dev-loop/templates/phase-doc.md"), "dev-loop template must be bundled");

  // EVERY bundled file must equal its source with `<!-- pi-only -->` blocks stripped (#837).
  // For marker-free docs this is a verbatim copy (stripPiOnlyBlocks is a no-op); docs that scope
  // Pi-runtime prose (e.g. main-agent-contract.md) bundle their Claude-applicable subset. Bundled
  // targets map back to source by dropping the `.claude/skills/` prefix → `skills/<...>`.
  const bundlePrefixes = [".claude/skills/docs/", ".claude/skills/dev-loop/templates/"];
  const bundled = assets.filter((a) => bundlePrefixes.some((p) => a.target.startsWith(p)));
  assert.ok(bundled.length >= 30, `expected the full bundled set, got ${bundled.length}`);
  for (const asset of bundled) {
    const source = asset.target.replace(/^\.claude\/skills\//, "skills/");
    assert.equal(
      asset.content,
      rewriteCliInvocation(stripPiOnlyBlocks(fs.readFileSync(path.join(repoRoot, source), "utf8"))),
      `${asset.target} must be its source with pi-only blocks stripped and the CLI token rewritten (${source})`,
    );
  }

  // Scope is structural; source wording is reviewed, not pinned by this projection test.
  const contract = bundled.find((a) => a.target.endsWith("docs/main-agent-contract.md"));
  assert.ok(contract, "main-agent-contract.md must be bundled");
  assertPiOnlyProjection(
    fs.readFileSync(path.join(repoRoot, "skills/docs/main-agent-contract.md"), "utf8"),
    contract.content,
  );

  // Skill projections additionally transform frontmatter and CLI invocations.
  const followup = assets.find((a) => a.target === ".claude/skills/copilot-pr-followup/SKILL.md");
  assert.ok(followup, "copilot-pr-followup skill must be generated");
  const source = "skills/copilot-pr-followup/SKILL.md";
  const raw = fs.readFileSync(path.join(repoRoot, source), "utf8");
  assertPiOnlyProjection(raw, followup.content);
  assert.equal(followup.content, transformSkill({ source, raw }));
});

test("Pi-only token limits allow the baseline but reject repeats and unlisted mirrors", () => {
  const target = ".claude/skills/docs/fixture.md";
  for (const [token, mention] of [
    ["extension/index.ts", "extension/index.ts"],
    ["pi-subagents", "pi-subagents/required-child-extensions"],
    [piSubagentEnvPrefix, `${piSubagentEnvPrefix}MAX_DEPTH`],
  ]) {
    const limits = { [target]: { [token]: 1 } };
    assert.equal(exceedsPiOnlyTokenLimit({ target, content: mention }, token, limits), false, token);
    assert.equal(exceedsPiOnlyTokenLimit({ target, content: `${mention} and ${mention}` }, token, limits), true, token);
    assert.equal(exceedsPiOnlyTokenLimit({ target, content: mention }, token, { [target]: {} }), true, token);
    const otherMirror = { target: ".claude/skills/docs/nested/fixture.md", content: mention };
    assert.equal(exceedsPiOnlyTokenLimit(otherMirror, token, limits), true, token);
  }
});

test("generated Claude shared docs do not exceed the Pi-only token baseline", () => {
  const docs = collectGeneratedAssets({ repoRoot }).filter(({ target }) => target.startsWith(".claude/skills/docs/"));
  assert.ok(docs.length > 0, "expected generated shared docs");
  for (const doc of docs) {
    for (const token of piOnlyTokens) {
      assert.ok(
        !exceedsPiOnlyTokenLimit(doc, token, piOnlyTokenLimits),
        `${doc.target} exceeds the allowed count for ${token}; wrap new Pi-runtime-only prose in pi-only markers in the source (CROSS-HARNESS-PI-ONLY-MIRROR).`,
      );
    }
  }
});

test("Pi-runtime-only prose is stripped from generated assets but retained in source (#817)", () => {
  const generated = fs.readFileSync(path.join(repoRoot, ".claude/agents/dev-loop.md"), "utf8");
  const source = fs.readFileSync(path.join(repoRoot, "agents/dev-loop.agent.md"), "utf8");
  assert.equal(generated.includes("maxSubagentDepth"), false, "generated dev-loop.md must not contain the Pi-runtime frontmatter key");
  assert.ok(source.includes("maxSubagentDepth"), "source dev-loop.agent.md must retain the Pi-complete frontmatter");
  // The Pi-only prose lives in the keyed harness:pi sections of the coordinator template (ADR 2482), which no mirror carries.
  const template = fs.readFileSync(path.join(repoRoot, "agents/templates/coordinator.md"), "utf8");
  for (const term of ["contact_supervisor", "subagent_supervisor", "<!-- section: harness:pi -->"]) {
    assert.ok(template.includes(term), `the coordinator template must retain Pi-complete prose: ${term}`);
    assert.equal(generated.includes(term), false, `generated dev-loop.md must not contain Pi-runtime prose: ${term}`);
  }
});

test("the coordinator template carries the fixer dispatchPayload sentence and the generated dev-loop agent carries no procedure", () => {
  const generated = collectGeneratedAssets({ repoRoot }).find((a) => a.target === ".claude/agents/dev-loop.md")?.content;
  const template = fs.readFileSync(path.join(repoRoot, "agents/templates/coordinator.md"), "utf8");
  const sentence = "A fixer dispatch is exactly the `dispatchPayload` that `scripts/loop/emit-fixer-work-order.mjs` prints (its pull line), never a prose brief.";
  assert.ok(template.includes(sentence));
  assert.equal(generated.includes(sentence), false);
  assert.equal(template.includes("worker or fixer dispatch names the linked issue"), false);
});

// The verdict shapes are covered by packages/core/test/gate-fanin.test.mjs (validateJudgeVerdict) and
// packages/core/test/spec-authority.test.mjs (validateSpecAuthorityVerdict); this test pins the judge projection.
test("judge agent projection names both verdict files and keeps the pull-only Bash denial wording", () => {
  const source = fs.readFileSync(path.join(repoRoot, "agents/judge.agent.md"), "utf8");
  const generated = collectGeneratedAssets({ repoRoot }).find((a) => a.target === ".claude/agents/judge.md")?.content;
  assert.match(source, /^tools: read, search, bash, write$/m);
  assert.ok(generated);
  assert.match(generated, /^tools: Read, Grep, Glob, Bash, Write$/m);
  // Bash exists only for the work-order pull (ADR 0106); the Bash gate denies everything else.
  const pull = "dev-loops-run scripts/github/pull-work-order.mjs j1790000000000-abcdef12";
  assert.equal(decideBashGate({ command: pull, agentType: "judge" }).decision, "allow");
  assert.equal(decideBashGate({ command: "bun test", agentType: "judge" }).decision, "deny");
  // #2678: the denial names Read as always available; the boundary is unchanged; the pull owns the digest check.
  const denial = decideBashGate({ command: "bun test", agentType: "judge" }).reason;
  assert.match(denial, /`Read`/);
  assert.doesNotMatch(denial, /Read\/Grep\/Glob/);
  assert.equal(decideBashGate({ command: "shasum -a 256 x", agentType: "judge" }).decision, "deny");
  assert.match(generated, /^tools: .*\bGrep\b.*\bGlob\b/m);
  assert.doesNotMatch(generated, /sha256 differs/);
  // The verdict file names live in the judge role template (ADR 2482); the agent definitions carry the pull line only.
  const template = fs.readFileSync(path.join(repoRoot, "agents/templates/judge.md"), "utf8");
  for (const name of ["judge-verdict.json", "spec-authority-verdict.json"]) {
    assert.ok(template.includes(name), `${name} is in the judge template`);
  }
});

test("watch procedure preserves the shared projection and wait_watch route link", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  const source = fs.readFileSync(path.join(repoRoot, "skills/docs/wait-watch-procedure.md"), "utf8");
  const generated = assets.find(a => a.target === ".claude/skills/docs/wait-watch-procedure.md");
  assert.ok(generated);
  assertPiOnlyProjection(source, generated.content);
  assert.equal(generated.content, rewriteCliInvocation(stripPiOnlyBlocks(source)));
  for (const content of [source, generated.content]) {
    assert.match(content, /loop startup --pr/);
    assert.match(content, /loop build-envelope --input/);
  }
  for (const file of ["skills/dev-loop/SKILL.md", ".claude/skills/dev-loop/SKILL.md"]) {
    const content = file.startsWith(".claude/")
      ? assets.find(a => a.target === file).content
      : fs.readFileSync(path.join(repoRoot, file), "utf8");
    assert.match(content, /\|\s*`wait_watch`\s*\|\s*\[[^\]]+\]\(\.\.\/docs\/wait-watch-procedure\.md\)\s*\|/);
  }
});

test("the committed .claude tree is byte-reproducible from the canonical sources (no drift)", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  assert.ok(assets.length > 0, "expected to generate at least one asset");
  const drifted = checkAssets(assets, { repoRoot });
  assert.deepEqual(
    drifted,
    [],
    `Generated .claude assets drifted from sources. Run \`node scripts/claude/generate-claude-assets.mjs\` and commit:\n${JSON.stringify(drifted, null, 2)}`,
  );
});

test("checkAssets flags an orphaned committed asset with no generating source", () => {
  // Simulate a consumer tree: write the real generated assets, then plant a stale file
  // that no source produces. checkAssets must report it as `orphaned`.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-assets-orphan-"));
  try {
    // Mirror the canonical sources into the temp root so collectGeneratedAssets has inputs.
    for (const dir of ["agents", "skills"]) {
      fs.cpSync(path.join(repoRoot, dir), path.join(tmpRoot, dir), { recursive: true });
    }
    const assets = collectGeneratedAssets({ repoRoot: tmpRoot });
    writeAssets(assets, { repoRoot: tmpRoot });
    assert.deepEqual(checkAssets(assets, { repoRoot: tmpRoot }), [], "freshly written tree must be clean");

    const orphan = path.join(tmpRoot, ".claude", "agents", "stale-removed.md");
    fs.writeFileSync(orphan, "stale\n", "utf8");
    const drifted = checkAssets(assets, { repoRoot: tmpRoot });
    assert.deepEqual(drifted, [{ target: ".claude/agents/stale-removed.md", reason: "orphaned" }]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("checkAssets flags a stale generated hook-bundle module but not hand-authored hooks (#843)", () => {
  // The hooks dir mixes generated bundle modules (banner-stamped) with hand-authored scripts.
  // Orphan detection must catch a generated module no longer produced (e.g. a dropped HOOK_BUNDLE
  // entry) while leaving hand-authored hooks (no banner) alone.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-hooks-orphan-"));
  try {
    const hooksDir = path.join(tmpRoot, ".claude", "hooks");
    fs.mkdirSync(hooksDir, { recursive: true });
    // A stale generated module: carries the generator banner, but no source produces it.
    fs.writeFileSync(
      path.join(hooksDir, "_stale-removed.mjs"),
      "// GENERATED from packages/core/src/loop/gone.mjs by scripts/claude/generate-claude-assets.mjs — do not edit; edit the source and regenerate.\nexport const x = 1;\n",
      "utf8",
    );
    // Hand-authored files (no banner) must never be flagged.
    fs.writeFileSync(path.join(hooksDir, "_hook-io.mjs"), "export function readHookInput() {}\n", "utf8");
    fs.writeFileSync(path.join(hooksDir, "hooks.json"), "{}\n", "utf8");

    // No sources present in tmpRoot → collectGeneratedAssets yields nothing; the only orphan is
    // the banner-stamped stale module.
    const drifted = checkAssets([], { repoRoot: tmpRoot });
    assert.deepEqual(drifted, [{ target: ".claude/hooks/_stale-removed.mjs", reason: "orphaned" }]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("direct slash commands are generated and map to the public dev-loop entrypoints (#972)", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  const byTarget = new Map(assets.map((a) => [a.target, a.content]));
  // Each public entrypoint has a generated `.claude/commands/<name>.md`.
  // Namespaced with a `loop-` prefix so the bare names do not collide with Claude Code
  // built-ins (`/status`, etc.) when loaded as project commands.
  for (const name of ["loop-start", "loop-auto", "loop-continue", "loop-start-spike", "loop-info", "loop-status"]) {
    assert.ok(byTarget.has(`.claude/commands/${name}.md`), `expected generated command ${name}.md`);
  }
  // Each wraps the matching public intent / read-only shortcut — no internal strategy names.
  assert.match(byTarget.get(".claude/commands/loop-start.md"), /start dev loop on issue \$ARGUMENTS/);
  assert.match(byTarget.get(".claude/commands/loop-auto.md"), /auto dev loop on issue \$ARGUMENTS/);
  // #988: /loop-continue is dual-routed — explicit issue/PR target, or bare (resolve the
  // single in-progress board item). Both forms still hand off to the dev-loop skill.
  assert.match(byTarget.get(".claude/commands/loop-continue.md"), /continue dev loop on \$ARGUMENTS/);
  assert.match(byTarget.get(".claude/commands/loop-continue.md"), /resolve-active-board-item\.mjs/);
  assert.match(byTarget.get(".claude/commands/loop-info.md"), /loop info --issue \$ARGUMENTS/);
  // #988 P2: /loop-start-spike wraps the shipped --spike intake — scaffold the inline
  // question, then hand off to `loop startup --spike <path>`; no new spike behavior.
  assert.match(byTarget.get(".claude/commands/loop-start-spike.md"), /scaffold-spike-file\.mjs/);
  assert.match(byTarget.get(".claude/commands/loop-start-spike.md"), /emit-coordinator-work-order\.mjs --entry fresh --harness claude --repo <owner\/name> --spike <path>/);
  // Commands are thin wrappers: they must not name internal strategies or invent routing.
  // Guard every canonical strategy id, in both underscore (strategy id) and hyphenated
  // (skill-dir) form, so an accidental `copilot-pr-followup` reference also fails.
  const internalStrategy = /copilot[_-]pr[_-]followup|issue[_-]intake|local[_-]implementation|reviewer[_-]fixer|final[_-]approval/;
  for (const name of ["loop-start", "loop-auto", "loop-continue", "loop-start-spike", "loop-info"]) {
    assert.ok(byTarget.has(`.claude/commands/${name}.md`), `expected generated command ${name}.md`);
    assert.equal(
      internalStrategy.test(byTarget.get(`.claude/commands/${name}.md`)),
      false,
      `${name}.md must not reference internal strategy names`,
    );
  }
});

test("every canonical agent and non-doc skill (unless excluded) has a generated counterpart", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  const targets = assets.map((a) => a.target);
  // Spot-check the known surfaces so an accidentally-skipped source is caught.
  for (const expected of [
    ".claude/agents/dev-loop.md",
    ".claude/agents/review.md",
    ".claude/skills/dev-loop/SKILL.md",
    ".claude/skills/local-implementation/SKILL.md",
  ]) {
    assert.ok(targets.includes(expected), `expected generated asset ${expected}`);
  }
  // Excluded skills (claude-sync: false / pi-only: true) must NOT be generated.
  assert.equal(
    targets.includes(".claude/skills/pi-session-audit/SKILL.md"),
    false,
    "pi-session-audit has claude-sync: false and must not be generated under .claude/skills/",
  );
});

test("a malformed plugin manifest fails asset generation loudly instead of writing garbage", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-assets-plugin-bad-"));
  try {
    fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "x", version: "9.9.9" }) + "\n", "utf8");
    fs.mkdirSync(path.join(tmpRoot, ".claude", ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, ".claude", ".claude-plugin", "plugin.json"), "{not json", "utf8");
    assert.throws(() => collectGeneratedAssets({ repoRoot: tmpRoot }), SyntaxError);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("plugin manifest version is a generated asset stamped from package.json (#1348)", () => {
  // Real repo: the manifest must be emitted with the package version.
  const assets = collectGeneratedAssets({ repoRoot });
  const manifest = assets.find((a) => a.target === ".claude/.claude-plugin/plugin.json");
  assert.ok(manifest, "plugin manifest must be a generated asset");
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(JSON.parse(manifest.content).version, pkg.version);

  // Consumer-shaped tree with a STALE committed manifest: checkAssets must flag it
  // out-of-date, and a plain generate must bring it in sync with zero manual edits.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-assets-plugin-"));
  try {
    fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ name: "x", version: "9.9.9" }) + "\n", "utf8");
    fs.mkdirSync(path.join(tmpRoot, ".claude", ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, ".claude", ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "dev-loops", version: "0.0.1", description: "d" }, null, 2) + "\n",
      "utf8",
    );
    const tmpAssets = collectGeneratedAssets({ repoRoot: tmpRoot });
    const drifted = checkAssets(tmpAssets, { repoRoot: tmpRoot });
    assert.ok(
      drifted.some((d) => d.target === ".claude/.claude-plugin/plugin.json" && d.reason === "out-of-date"),
      `stale manifest version must be flagged, got ${JSON.stringify(drifted)}`,
    );
    writeAssets(tmpAssets, { repoRoot: tmpRoot });
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmpRoot, ".claude", ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(onDisk.version, "9.9.9");
    assert.equal(onDisk.name, "dev-loops", "non-version manifest fields stay hand-authored");
    assert.ok(
      !checkAssets(tmpAssets, { repoRoot: tmpRoot }).some((d) => d.target === ".claude/.claude-plugin/plugin.json"),
      "freshly generated manifest must be clean",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("generator --help exits 0 and unknown flags exit 1 without writing (#2569)", () => {
  const status = () => spawnSync("git", ["status", "--porcelain"], { cwd: repoRoot, encoding: "utf8" }).stdout;
  // mtimes catch byte-identical rewrites that git status cannot see.
  const mtimes = () => {
    const out = {};
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else out[p] = fs.statSync(p).mtimeMs;
      }
    };
    walk(path.join(repoRoot, ".claude"));
    return out;
  };
  const before = status();
  const mtimesBefore = mtimes();
  assert.ok(Object.keys(mtimesBefore).length > 0, "expected generated .claude files");
  const run = (flag) => spawnSync(process.execPath, ["scripts/claude/generate-claude-assets.mjs", flag], { cwd: repoRoot, encoding: "utf8" });
  for (const flag of ["--help", "-h"]) {
    const help = run(flag);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);
  }
  const bogus = run("--bogus");
  assert.equal(bogus.status, 1);
  assert.match(bogus.stderr, /Usage:/);
  assert.equal(status(), before);
  assert.deepEqual(mtimes(), mtimesBefore);
});
