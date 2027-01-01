// One table of imports, answered by the review bundle and by the developer brief.
import assert from "node:assert/strict";
import { test } from "bun:test";

import { buildAdjacentBundle } from "../../scripts/github/build-adjacent-bundle.mts";
import { buildImplementationBrief } from "../../scripts/loop/implementation-brief.mts";
import { runGitFixture, withFiles } from "../_helpers.mjs";

// [name, importer, its source, the other files, the file the import names]
const ROWS = [
  ["named import", "a.mjs", 'import { x } from "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["multi-line import", "a.mjs", 'import {\n  x,\n} from "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["side-effect import", "a.mjs", 'import "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["dynamic import", "a.mjs", 'await import("./t.mjs");', ["t.mjs"], ["t.mjs"]],
  ["require", "a.cjs", 'require("./t.cjs");', ["t.cjs"], ["t.cjs"]],
  ["re-export", "a.mjs", 'export * from "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["extensionless", "a.mjs", 'import "./t";', ["t.mjs"], ["t.mjs"]],
  ["extensionless to .mts", "a.mjs", 'import "./t";', ["t.mts"], ["t.mts"]],
  ["extensionless with two candidates", "a.mjs", 'import "./t";', ["t.js", "t.mjs"], ["t.mjs"]],
  ["extensionless to .ts from .ts", "a.ts", 'import "./t";', ["t.ts"], ["t.ts"]],
  ["extensionless to .ts from .mts", "a.mts", 'import "./t";', ["t.ts"], ["t.ts"]],
  [".js names the .ts file, from .ts", "a.ts", 'import "./t.js";', ["t.ts"], ["t.ts"]],
  [".js names the .ts file, from .mts", "a.mts", 'import "./t.js";', ["t.ts"], ["t.ts"]],
  [".js with both files, from .ts", "a.ts", 'import "./t.js";', ["t.js", "t.ts"], ["t.ts"]],
  [".js names the .ts file, from .mjs", "a.mjs", 'import "./t.js";', ["t.ts"], []],
  ["directory index", "a.mjs", 'import "./d";', ["d/index.mjs"], ["d/index.mjs"]],
  ["line comment", "a.mjs", '// import "./t.mjs";', ["t.mjs"], []],
  ["block comment", "a.mjs", '/* import x from "./t.mjs"; */', ["t.mjs"], []],
  ["import text inside a string", "a.mjs", `const s = 'import "./t.mjs"';`, ["t.mjs"], []],
  ["import text inside a template", "a.mjs", 'const s = `import "./t.mjs"`;', ["t.mjs"], []],
  ["package specifier", "a.mjs", 'import "t";', ["t.mjs"], []],
  ["after a regex with a quote", "a.mjs", 'const r = /[\'"]/g;\nimport "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["after a regex with a backtick", "a.mjs", 'const r = s.split(/`/);\nawait import("./t.mjs");', ["t.mjs"], ["t.mjs"]],
  ["after a regex with a comment opener", "a.mjs", 'const r = () => { return /\\/*/; };\nimport "./t.mjs";', ["t.mjs"], ["t.mjs"]],
  ["after two divisions", "a.mjs", 'const n = a / 2; import "./t.mjs"; const m = b / 2;', ["t.mjs"], ["t.mjs"]],
  ["inside a template substitution", "a.mjs", 'const s = `a ${await import("./t.mjs")} b`;', ["t.mjs"], ["t.mjs"]],
  ["after a nested template", "a.mjs", 'const s = `${ { a: `${1}` }.a } import "./u.mjs"`;\nimport "./t.mjs";', ["t.mjs", "u.mjs"], ["t.mjs"]],
];

test("the bundle and the brief resolve each import of the table to the same file", async () => {
  const files = Object.fromEntries(ROWS.flatMap(([, importer, source, others], row) =>
    [[`r${row}/${importer}`, source], ...others.map((other) => [`r${row}/${other}`, ""])]));
  await withFiles(files, async (root) => {
    runGitFixture(root, ["init", "-q"]);
    runGitFixture(root, ["add", "-A"]);
    const paths = ROWS.flatMap(([, , , others], row) => others.map((other) => `r${row}/${other}`));
    const body = "## AC / DoD matrix\n\n| Acceptance criterion | Definition of done |\n|---|---|\n| a | b |\n";
    const { importers } = await buildImplementationBrief({ body, repoRoot: root, paths });
    for (const [row, [name, importer, , others, expected]] of ROWS.entries()) {
      const bundle = await buildAdjacentBundle({ changedFiles: [`r${row}/${importer}`], repoRoot: root });
      assert.deepEqual(bundle.files.filter((file) => file.role === "imports").map((file) => file.path), expected.map((file) => `r${row}/${file}`), `bundle: ${name}`);
      assert.deepEqual(others.filter((other) => importers[`r${row}/${other}`].files.includes(`r${row}/${importer}`)), expected, `brief: ${name}`);
    }
  });
});
