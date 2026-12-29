// The import rules of the target structure. Each file is parsed once, and every row reads the same graph.
// Each row holds the exact list of its present breaches: a new breach fails, and so does a listed breach that is gone.
// A row may be removed or its count lowered, and a row is never added for a new breach.
// shortcut: the test recognizes the syntax forms that occur in this repository; add a later form when it first occurs.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { test } from "bun:test";
import ts from "typescript";

import { withFiles } from "../_helpers.mjs";

const REPO = path.resolve(import.meta.dirname, "../..");
const manifest = (file) => JSON.parse(readFileSync(path.join(REPO, file), "utf8"));
const PKG = manifest("package.json");
const CORE_EXPORTS = manifest("packages/core/package.json").exports;


/** The folders of a "files" list. A glob, or a slash that does not match the disk, would shrink the scan silently. */
function shippedFolders(root, entries) {
  return entries.flatMap((entry) => {
    if (/[*?[\]{}]/u.test(entry)) throw new Error(`package.json files: ${entry} uses glob syntax; list the path`);
    if (entry.startsWith("!")) return [];
    const stats = statSync(path.join(root, entry.replace(/\/$/u, "")), { throwIfNoEntry: false });
    if (stats && stats.isDirectory() !== entry.endsWith("/")) throw new Error(`package.json files: ${entry}: end a folder, and only a folder, with "/"`);
    return entry.endsWith("/") ? [entry.slice(0, -1)] : [];
  });
}

const SHIPPED_FOLDERS = shippedFolders(REPO, PKG.files);
const SOURCE_DIRS = [...SHIPPED_FOLDERS, ...readdirSync(path.join(REPO, "packages")).map((name) => `packages/${name}/src`)];
const SOURCE_FILE = /\.(?:c|m)?[jt]sx?$/u;

/** The `.mts` source of a `.mjs` name. */
const onDisk = (file) => [file, file.replace(/\.mjs$/u, ".mts"), file.replace(/\.js$/u, ".ts")].find(existsSync) ?? file;

/** The repo-relative file a specifier names, or null for a Node builtin or a third-party package. */
function resolve(root, from, spec) {
  let target = null;
  if (spec.startsWith(".")) target = path.resolve(root, path.dirname(from), spec);
  else if (spec === "@dev-loops/gh-wire") target = path.join(root, "packages/gh-wire/src/index.ts");
  else if (spec === "@dev-loops/core" || spec.startsWith("@dev-loops/core/")) {
    const entry = CORE_EXPORTS[`.${spec.slice("@dev-loops/core".length)}`];
    const file = typeof entry === "string" ? entry : entry?.import ?? entry?.default;
    if (file) target = path.join(root, "packages/core", file);
  }
  return target && path.relative(root, onDisk(target)).split(path.sep).join("/");
}

const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : null);

const isScope = (node) => ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node)
  || ts.isFunctionLike(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node);
const enclosingScope = (node) => (isScope(node.parent) ? node.parent : enclosingScope(node.parent));

/** An empty literal, or a Map or Set built without elements. */
function isEmptyCollection(node) {
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  if (!node) return false;
  if (ts.isArrayLiteralExpression(node)) return node.elements.length === 0;
  if (ts.isObjectLiteralExpression(node)) return node.properties.length === 0;
  if (!ts.isNewExpression(node) || !/^(?:Weak)?(?:Map|Set)$/u.test(node.expression.getText())) return false;
  const [first, ...rest] = node.arguments ?? [];
  return !first || (!rest.length && ts.isArrayLiteralExpression(first) && !first.elements.length);
}

const MUTATORS = /^(?:add|set|delete|clear|push|pop|shift|unshift|splice|sort|reverse)$/u;

/** The name a property chain such as `a.b[0]` starts from, or null. */
function chainRoot(node) {
  while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isNonNullExpression(node)
    || ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
  return ts.isIdentifier(node) ? node : null;
}

/** The property that `node` assigns, increments, deletes or calls a mutating method on, or null. */
function mutated(node) {
  const isAccess = (target) => ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return isAccess(node.left) ? node.left : null;
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
    && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return isAccess(node.operand) ? node.operand : null;
  if (ts.isDeleteExpression(node)) return node.expression;
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATORS.test(node.expression.name.text) ? node.expression : null;
}

/** Imports, re-exports, reads of environment and clock, mutable module state and git starts of one file. */
function parse(root, file) {
  const source = ts.createSourceFile(file, readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  const line = (node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const info = { file, generated: source.text.startsWith("// GENERATED from "), imports: [], reexports: [], reads: [], state: [], gitStarts: [] };
  const imported = new Map();
  // Filled module constants, by name, and the names of the mutated properties' roots.
  const constants = new Map();
  const mutations = [];
  // Per scope: each declared name and its initializer, or null when there is none.
  const scopes = new Map();
  const declare = (node, name, value) => {
    const scope = enclosingScope(node);
    if (!scopes.has(scope)) scopes.set(scope, new Map());
    scopes.get(scope).set(name, value ?? null);
  };
  const scopeOf = (use) => {
    for (let node = use.parent; node; node = node.parent) {
      if (scopes.get(node)?.has(use.text)) return node;
    }
    return null;
  };
  const lookup = (use) => scopes.get(scopeOf(use))?.get(use.text) ?? null;
  const add = (node, spec, typeOnly, dynamic = false) => info.imports.push({ line: line(node), spec, typeOnly, dynamic, target: resolve(root, file, spec) });

  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      // Under verbatimModuleSyntax an inline `type` keeps the load.
      add(statement, statement.moduleSpecifier.text, Boolean(clause?.isTypeOnly));
      const bindings = clause?.namedBindings;
      const locals = [clause?.name, ...(named ?? []).map((element) => element.name), bindings && ts.isNamespaceImport(bindings) ? bindings.name : null];
      for (const name of locals.filter(Boolean)) imported.set(name.text, statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement)) {
      const spec = literal(statement.moduleSpecifier);
      if (spec) {
        add(statement, spec, statement.isTypeOnly);
        info.reexports.push({ line: line(statement), from: spec });
      } else {
        const names = statement.exportClause?.elements?.map((e) => (e.propertyName ?? e.name).text) ?? [];
        for (const from of new Set(names.map((name) => imported.get(name)).filter(Boolean))) info.reexports.push({ line: line(statement), from });
      }
    } else if (ts.isVariableStatement(statement)) {
      const constant = statement.declarationList.flags & ts.NodeFlags.Const;
      const exported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      for (const { name, initializer } of statement.declarationList.declarations) {
        const from = exported && initializer && ts.isIdentifier(initializer) && imported.get(initializer.text);
        if (from) info.reexports.push({ line: line(statement), from });
        // shortcut: a filled constant counts as state only when this file mutates it by name; an alias, Object.assign or an importer is not seen.
        if (!constant || isEmptyCollection(initializer)) info.state.push({ line: line(statement), name: name.getText() });
        else constants.set(name.getText(), line(statement));
      }
    }
  }

  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) declare(node, node.name.text, node.body);
    else if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) declare(node, node.name.getText(), node.initializer);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const spec = literal(node.arguments[0]);
      if (spec) add(node, spec, false, true);
    } else if (ts.isCallExpression(node) && node.expression.getText() === "require") {
      const spec = literal(node.arguments[0]);
      if (spec) add(node, spec, false);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      // The `require` of this form is no call expression.
      add(node, node.moduleReference.expression.text, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      // `import("x").Y` and `typeof import("x")` in a type position.
      const spec = literal(node.argument.literal);
      if (spec) add(node, spec, true);
    } else if (ts.isIdentifier(node) && node.text === "process" && ((node.parent.name !== node && node.parent.propertyName !== node)
      || ts.isShorthandPropertyAssignment(node.parent) || node.parent.getText() === "globalThis.process")) {
      const read = ts.isPropertyAccessExpression(node.parent) ? node.parent : node;
      info.reads.push({ line: line(node), name: read.getText() });
    } else if (ts.isPropertyAccessExpression(node) && /^(?:Date\.now|performance\.now|Bun\.env|import\.meta\.env)$/u.test(node.getText())) {
      info.reads.push({ line: line(node), name: node.getText() });
    } else if (ts.isNewExpression(node) && node.expression.getText() === "Date" && !node.arguments?.length) {
      info.reads.push({ line: line(node), name: "new Date()" });
    } else if (ts.isCallExpression(node) && node.expression.getText() === "Date") {
      info.reads.push({ line: line(node), name: "Date()" });
    }
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const [first] = node.arguments;
      const starter = /(?:exec|spawn|run)\w*$/iu.test(node.expression.getText());
      // An exec, spawn or run call may name the command in the `command` property of an object argument.
      const object = starter && ts.isObjectLiteralExpression(first);
      const value = object ? first.properties.find((p) => p.name?.getText() === "command")?.initializer : first;
      // An argv start names "git". A shell start begins the command string of an exec, spawn or run call with it.
      const command = value && ts.isTemplateExpression(value) ? value.head.text : literal(value);
      const shell = /^git\s/u.test(command ?? "") && starter;
      // The options are the object itself, or follow the command string of a shell start or the argv list of an argv start.
      if (command === "git" || shell || first.getText() === "gitCommand") info.gitStarts.push({ node, optionsFrom: object ? 0 : shell ? 1 : 2 });
    }
    const target = mutated(node) && chainRoot(mutated(node));
    if (target) mutations.push(target);
    ts.forEachChild(node, visit);
  };
  visit(source);
  // Resolved after the walk, when every scope knows its names.
  for (const use of mutations) {
    if (scopeOf(use) !== source || !constants.has(use.text)) continue;
    info.state.push({ line: constants.get(use.text), name: use.text });
    constants.delete(use.text);
  }

  // A git start may get the shared environment through a constant, a default or a wrapper of the same file.
  // shortcut: an environment that arrives as a parameter without a default counts as a breach.
  // A command string that reaches the start through a variable or a later argument is not seen.
  const expand = (node, seen) => {
    let text = node.getText();
    const walk = (child) => {
      // The name in `process.env` or `{ env: x }` is no use of a variable.
      const isName = (ts.isPropertyAccessExpression(child.parent) || ts.isPropertyAssignment(child.parent)) && child.parent.name === child;
      const value = !isName && ts.isIdentifier(child) && lookup(child);
      if (value && !seen.has(value)) {
        seen.add(value);
        text += expand(value, seen);
      }
      ts.forEachChild(child, walk);
    };
    walk(node);
    return text;
  };
  // Of an options object only `env` and the spreads can carry the environment.
  const envParts = (node) => (ts.isObjectLiteralExpression(node)
    ? node.properties.flatMap((p) => (ts.isSpreadAssignment(p) ? envParts(p.expression) : p.name?.getText() === "env" ? [p.initializer ?? p.name] : []))
    : [node]);
  // The environment comes from the options or from the called wrapper.
  info.gitStarts = info.gitStarts
    .filter(({ node, optionsFrom }) => ![node.expression, ...node.arguments.slice(optionsFrom).flatMap(envParts)].some((part) => expand(part, new Set()).includes("gitEnvNoDirOverrides")))
    .map(({ node }) => line(node));
  return info;
}

/** The parsed source files under `root`, by repo-relative path. */
function buildGraph(root) {
  const graph = new Map();
  for (const dir of SOURCE_DIRS) {
    if (!existsSync(path.join(root, dir))) continue;
    for (const name of readdirSync(path.join(root, dir), { recursive: true })) {
      const file = `${dir}/${name.split(path.sep).join("/")}`;
      if (!SOURCE_FILE.test(file) || /(?:^|\/)(?:node_modules|vendor)\//u.test(file) || !statSync(path.join(root, file)).isFile()) continue;
      graph.set(file, parse(root, file));
    }
  }
  return graph;
}

const under = (file, ...dirs) => dirs.some((dir) => file === dir || file.startsWith(`${dir}/`));
const packageName = (spec) => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
const imports = (graph) => [...graph.values()].flatMap(({ file, imports: list }) => list.map((entry) => ({ ...entry, file })));
const forbidden = (graph, isBreach) => imports(graph).filter(isBreach).map(({ file, line, spec, target }) => ({ file, line, key: `${file} -> ${target ?? spec}` }));

// The shipped set: the folders of the "files" list. A file entry of that list ships one file and is not scanned.
const SHIPPED = PKG.files.filter((entry) => !entry.startsWith("!")).map((entry) => entry.replace(/\/$/u, ""));
const UNSHIPPED = PKG.files.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1).replace(/\/$/u, ""));
const shipped = (file) => under(file, ...SHIPPED) && !under(file, ...UNSHIPPED);
const shippedSource = (file) => under(file, ...SHIPPED_FOLDERS);
const OPTIONAL_PEERS = Object.entries(PKG.peerDependenciesMeta ?? {}).filter(([, meta]) => meta.optional).map(([name]) => name);
const DECLARED = new Set(Object.keys({ ...PKG.dependencies, ...PKG.peerDependencies }));
// A bare specifier that starts with a folder of this repository is a forgotten "./".
const TOP_DIRS = ["cli", "lib", "scripts", "extension", "skills", "agents", "packages", "test", "docs", "changes", "commands", "docker", "schemas"];

// The last four forms are a script with no guard: at the top level it calls main() or report(), reads the argv or writes to stdout.
const CLI_ENTRY = /isDirect(?:Cli)?Run\(import\.meta|import\.meta\.main|isEntryScript\(|^(?:await |void )?main\(|^(?:export )?(?:const|let|var) .*process\.argv|^process\.stdout\.write\(|^report\(/mu;
const hasCliEntry = (root) => {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) cache.set(file, existsSync(path.join(root, file)) && CLI_ENTRY.test(readFileSync(path.join(root, file), "utf8")));
    return cache.get(file);
  };
};

/** Every module that `entry` loads, itself included. */
function closure(graph, entry) {
  const seen = new Set([entry]);
  for (const file of seen) {
    for (const { target, typeOnly } of graph.get(file)?.imports ?? []) if (target && !typeOnly) seen.add(target);
  }
  return seen;
}

const PURE = [
  "scripts/github/_verdict-body.mts",
  "scripts/github/_gate-finding-text.mts",
  "scripts/lib/head-sha.mts",
  "packages/core/src/loop/finding.mts",
];
const EFFECT_MODULES = /^(?:node:)?(?:child_process|cluster|dgram|dns|fs|http|http2|https|net|os|perf_hooks|process|readline|sqlite|tls|worker_threads)(?:\/|$)|^bun(?::|$)|^@octokit\//u;

function impure(graph) {
  const files = new Set(PURE.filter((file) => graph.has(file)).flatMap((entry) => [...closure(graph, entry)]));
  return [...files].flatMap((file) => {
    const { imports: list = [], reads = [], state = [] } = graph.get(file) ?? {};
    return [
      ...list.filter(({ spec, typeOnly }) => !typeOnly && EFFECT_MODULES.test(spec)).map(({ line, spec }) => ({ file, line, key: `${file} -> ${spec}` })),
      ...reads.map(({ line, name }) => ({ file, line, key: `${file} reads ${name}` })),
      ...state.map(({ line, name }) => ({ file, line, key: `${file} holds ${name}` })),
    ];
  });
}

/** Each import inside a cycle: the edges of the strongly connected components. */
function cycleEdges(graph) {
  const loads = new Map([...graph.keys()].map((file) => [file, closure(graph, file)]));
  return forbidden(graph, ({ file, target, typeOnly }) => !typeOnly && target !== file && loads.get(target)?.has(file));
}

// A generated copy repeats its source, so only the rules of the packed install read it.
const INSTALL_RULES = new Set(["shipped", "optional-peer", "declared-package"]);

const RULES = {
  core: {
    allowed: "core imports only core, gh-wire and packages",
    breaches: (graph) => forbidden(graph, ({ file, target }) => under(file, "packages/core/src") && target && !under(target, "packages/core", "packages/gh-wire")),
  },
  "gh-wire": {
    allowed: "gh-wire imports only its own modules, Node modules and third-party packages",
    breaches: (graph) => forbidden(graph, ({ file, target }) => under(file, "packages/gh-wire/src") && target && !under(target, "packages/gh-wire")),
  },
  "package-root": {
    allowed: "a file of the same package",
    breaches: (graph) => forbidden(graph, ({ file, spec }) => /^packages\/[^/]+\/src\//u.test(file) && (spec.startsWith(".")
      ? !under(path.posix.join(path.posix.dirname(file), spec), file.split("/").slice(0, 2).join("/"))
      : TOP_DIRS.includes(spec.split("/")[0]))),
  },
  shipped: {
    allowed: "a file that the package.json files list ships",
    breaches: (graph) => forbidden(graph, ({ file, spec }) => shippedSource(file) && shipped(file)
      && (spec.startsWith(".") ? !shipped(path.posix.join(path.posix.dirname(file), spec)) : TOP_DIRS.includes(spec.split("/")[0]))),
  },
  "optional-peer": {
    allowed: "a guarded dynamic import() of the optional peer",
    breaches: (graph) => forbidden(graph, ({ file, spec, typeOnly, dynamic }) => shippedSource(file) && !typeOnly && !dynamic && OPTIONAL_PEERS.includes(packageName(spec))),
  },
  "declared-package": {
    allowed: "a dependency or peer dependency of package.json, or a Node builtin",
    breaches: (graph) => forbidden(graph, ({ file, spec, typeOnly, dynamic }) => shippedSource(file) && !typeOnly && !dynamic
      && !/^[./]|^node:/u.test(spec) && !isBuiltin(packageName(spec)) && !DECLARED.has(packageName(spec))),
  },
  "core-entry": {
    allowed: "the @dev-loops/core package entry",
    breaches: (graph) => forbidden(graph, ({ file, spec }) => under(file, "scripts", "lib", "cli", "extension") && spec.includes("packages/core/src/")),
  },
  "pi-adapter": {
    allowed: "extension/pi-extension-adapter.ts",
    breaches: (graph) => forbidden(graph, ({ file, spec }) => under(file, "extension", "packages/core/src/harness")
      && file !== "extension/pi-extension-adapter.ts" && spec.startsWith("@earendil-works/pi-")),
  },
  "no-cli": {
    allowed: "a module of scripts/lib or of a package",
    breaches: (graph) => forbidden(graph, ({ file, target }) => under(file, "scripts") && target && under(target, "cli", "extension")),
  },
  "scripts-lib": {
    allowed: "scripts/lib or a package",
    breaches: (graph) => forbidden(graph, ({ file, target }) => under(file, "scripts/lib") && target && under(target, "scripts", "cli", "extension", "lib") && !under(target, "scripts/lib")),
  },
  "library-command": {
    allowed: "a library module; move the shared function out of the command",
    breaches: (graph, root) => {
      const command = hasCliEntry(root);
      return forbidden(graph, ({ file, target }) => under(file, "scripts") && (path.posix.basename(file).startsWith("_") || !command(file)) && target && under(target, "scripts") && command(target));
    },
  },
  "context-writer": {
    allowed: "the module that owns the reader, path or constant",
    breaches: (graph) => forbidden(graph, ({ target }) => target === "scripts/github/write-gate-context.mts"),
  },
  cycle: { allowed: "no import back to the importer; move the shared part to a leaf module", breaches: cycleEdges },
  pure: { allowed: "take the value as an input of the function", breaches: impure },
  "git-env": {
    allowed: "git starts with env: gitEnvNoDirOverrides()",
    breaches: (graph) => [...graph.values()].flatMap(({ file, gitStarts }) => gitStarts.map((line) => ({ file, line, key: file }))),
  },
  "re-export": {
    allowed: "an import from the module that owns the name",
    breaches: (graph) => [...graph.values()].filter(({ file }) => !file.endsWith("/index.mts") && !under(file, "packages/gh-wire"))
      .flatMap(({ file, reexports }) => reexports
        // Permanent: the pi-adapter rule makes this file the only door to the Pi packages.
        .filter(({ from }) => !(file === "extension/pi-extension-adapter.ts" && from.startsWith("@earendil-works/pi-")))
        .map(({ line, from }) => ({ file, line, key: `${file} -> ${from}` }))),
  },
};

// The present breaches of each rule, under the slice that removes them. A row is the key of a breach, or
// `[key, count]` for a key with several sites. "none named": no issue of the epic names a slice for the row.
const LISTED = {
  "scripts-lib": {},
  "library-command": {
    "surface-markers": [
      "scripts/github/_gate-finding-surface.mts -> scripts/github/post-gate-findings.mts",
      "scripts/github/_policy-change-approval.mts -> scripts/github/post-gate-findings.mts",
      "scripts/github/_signed-decision-handoff.mts -> scripts/github/post-gate-findings.mts",
      "scripts/github/_untrusted-skip-note.mts -> scripts/github/post-gate-findings.mts",
    ],
    "surface-rounds": [
      "scripts/github/_gate-finding-surface.mts -> scripts/github/edit-pr.mts",
      "scripts/github/_gate-finding-surface.mts -> scripts/github/list-review-threads.mts",
    ],
    "ctx-angles": ["scripts/loop/_self-check-items.mts -> scripts/github/write-gate-context.mts"],
    "detector-split": ["scripts/github/_draft-transition.mts -> scripts/loop/detect-pr-gate-coordination-state.mts"],
    "size-decision": ["scripts/loop/early-surface-checks.mts -> scripts/loop/check-size-budget.mts"],
    "types-evidence": [
      "scripts/github/_carried-verdict.mts -> scripts/github/classify-base-merge-carry.mts",
      "scripts/github/_stale-round-retirement.mts -> scripts/github/retire-gate-round.mts",
    ],
    "types-dispatch": ["scripts/github/_stale-round-retirement.mts -> scripts/github/verify-fresh-review-context.mts"],
    "runner-review": [
      "scripts/github/_review-thread-mutations.mts -> scripts/github/capture-review-threads.mts",
      "scripts/loop/_copilot-convergence-carry.mts -> scripts/github/capture-review-threads.mts",
    ],
    "runner-spec": [
      "scripts/github/_role-template.mts -> scripts/loop/spec-lint.mts",
      "scripts/loop/implementation-brief.mts -> scripts/loop/spec-lint.mts",
    ],
    "runner-detect": [
      "scripts/loop/_loop-evidence.mts -> scripts/loop/detect-copilot-loop-state.mts",
      "scripts/loop/_loop-evidence.mts -> scripts/loop/detect-reviewer-loop-state.mts",
      "scripts/loop/_pre-pr-stale-surface.mts -> scripts/loop/detect-issue-refinement-artifact.mts",
    ],
    "runner-checks": [
      "scripts/loop/early-surface-checks.mts -> scripts/loop/check-adr-tripwire.mts",
      "scripts/loop/implementation-brief.mts -> scripts/loop/check-adr-tripwire.mts",
      "scripts/loop/standing-authorization.mts -> scripts/loop/check-adr-tripwire.mts",
    ],
    "runner-ui": ["scripts/loop/usability-driver.mts -> scripts/loop/ui-review-drive.mts"],
    "none named": [
      "scripts/loop/_retrospective-checkpoint.mts -> scripts/loop/checkpoint-contract.mts",
    ],
  },
  "context-writer": {
    "ctx-angles": [
      "scripts/github/emit-fanout-dispatch.mts -> scripts/github/write-gate-context.mts",
      "scripts/github/resolve-angle-carry-forward.mts -> scripts/github/write-gate-context.mts",
      "scripts/loop/_self-check-items.mts -> scripts/github/write-gate-context.mts",
      "scripts/loop/resolve-gate-dispatch.mts -> scripts/github/write-gate-context.mts",
    ],
  },
  cycle: {
    "transport-end": [
      "packages/gh-wire/src/gh-call-log.ts -> packages/gh-wire/src/gh.ts",
      "packages/gh-wire/src/gh-call-log.ts -> packages/gh-wire/src/gh-throttle.ts",
      "packages/gh-wire/src/gh-throttle.ts -> packages/gh-wire/src/gh.ts",
      "packages/gh-wire/src/gh-throttle.ts -> packages/gh-wire/src/test-mode-write-guard.ts",
      "packages/gh-wire/src/gh.ts -> packages/gh-wire/src/run-child.ts",
      "packages/gh-wire/src/run-child.ts -> packages/gh-wire/src/gh-call-log.ts",
      "packages/gh-wire/src/run-child.ts -> packages/gh-wire/src/gh-throttle.ts",
      "packages/gh-wire/src/run-child.ts -> packages/gh-wire/src/gh.ts",
      "packages/gh-wire/src/test-mode-write-guard.ts -> packages/gh-wire/src/run-child.ts",
    ],
    "size-decision": [
      "scripts/github/detect-checkpoint-evidence.mts -> scripts/loop/check-size-budget.mts",
      "scripts/loop/check-size-budget.mts -> scripts/github/detect-checkpoint-evidence.mts",
    ],
    "none named": [
      "packages/core/src/github/ask-merge-approval.mjs -> packages/core/src/github/merge-owner-grant.mjs",
      "packages/core/src/github/merge-owner-grant.mjs -> packages/core/src/github/ask-merge-approval.mjs",
      "scripts/loop/_pr-runner-coordination.mts -> scripts/loop/_stale-runner-detection.mts",
      "scripts/loop/_stale-runner-detection.mts -> scripts/loop/_pr-runner-coordination.mts",
    ],
  },
  pure: {
    "shell-end": ["packages/core/src/github/comment-trust.mts holds trustConfig"],
    "none named": ["scripts/lib/head-sha.mts reads process.env"],
  },
  "git-env": {
    merge: [["scripts/github/merge-pr.mjs", 3]],
    "runner-spec": ["scripts/loop/check-adr-tripwire.mts"],
    "none named": [
      // Hand-written hooks import only Node modules and their own hook files.
      [".claude/hooks/_fixer-grants.mjs", 2],
      ".claude/hooks/post-tool-use-ask-approval.mjs",
      [".claude/hooks/pre-tool-use-bash-gate.mjs", 2],
      [".claude/hooks/pre-tool-use-write-guard.mjs", 3],
      [".claude/hooks/subagent-stop-uncommitted-guard.mjs", 3],
      ["cli/index.mjs", 3],
      ["extension/checks.ts", 2],
      ["extension/post-merge-update.ts", 5],
      ["packages/core/src/loop/worktree-guard.mjs", 3],
      "scripts/controller/probes/u3-main-thread.mts",
      ["scripts/controller/probes/u6-claim-block.mts", 6],
      "scripts/github/_operator-path-commits.mts",
      ["scripts/github/_patch-id.mts", 4],
      "scripts/github/classify-base-merge-carry.mts",
      "scripts/loop/emit-fixer-work-order.mts",
      ["scripts/loop/refresh-pr-base.mts", 7],
      ["scripts/loop/resolve-pr-conflicts.mts", 6],
      "scripts/release/assert-gh-wire-release.mts",
      "scripts/release/build-packages.mts",
      ["scripts/release/verify-release-approval.mts", 2],
      "scripts/security/scan-staged-diff.mts",
      "skills/dev-loop/scripts/post-gate-verdict-fallback.mjs",
    ],
  },
  "re-export": {
    "transport-end": [
      "packages/core/src/cli/primitives.mts -> ../github/issue-writes.mts",
      "packages/core/src/cli/primitives.mts -> ../github/run-child.mts",
      "packages/core/src/github/board-transport.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/ci-issue-transport.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/gh-call-log.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/gh-throttle.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/gh.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/issue-ops.mts -> ./issue-reads.mts",
      "packages/core/src/github/issue-ops.mts -> ./issue-writes.mts",
      "packages/core/src/github/repo-slug.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/rest-reads.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/review-threads.mts -> ./gh.mts",
      "packages/core/src/github/run-child.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/test-mode-write-guard.mts -> @dev-loops/gh-wire",
      "packages/core/src/github/write-transport.mts -> @dev-loops/gh-wire",
      "packages/core/src/loop/git-env.mts -> @dev-loops/gh-wire",
      "scripts/github/capture-review-threads.mts -> ./_review-threads-read.mts",
      "scripts/github/capture-review-threads.mts -> @dev-loops/core/github/pr-reads",
      "scripts/github/detect-linked-issue-pr.mts -> @dev-loops/core/github/issue-ops",
      "scripts/github/list-review-threads.mts -> @dev-loops/core/github/pr-reads",
      "scripts/github/post-gate-findings.mts -> @dev-loops/core/github/gh",
      "scripts/github/post-gate-findings.mts -> @dev-loops/core/github/pr-reads",
      "scripts/github/view-pr.mts -> @dev-loops/core/github/pr-reads",
      "scripts/loop/_inspect-run-viewer-adapter.mts -> @dev-loops/core/github/gh",
    ],
    "shell-end": [
      "scripts/_cli-primitives.mts -> @dev-loops/core/cli/primitives",
      "scripts/_core-helpers.mts -> ./lib/format-cli-error.mts",
      "scripts/_core-helpers.mts -> @dev-loops/core/cli/helpers",
      "scripts/_core-helpers.mts -> @dev-loops/core/github/copilot-helpers",
      "scripts/_core-helpers.mts -> @dev-loops/core/github/review-threads",
      "scripts/_core-helpers.mts -> @dev-loops/core/loop/phase-files",
      "scripts/refine/_refine-helpers.mts -> ../_core-helpers.mts",
    ],
    "gate-table": [
      ["scripts/github/_gate-finding-surface.mts -> ./_gate-finding-text.mts", 2],
      "scripts/github/_gate-finding-surface.mts -> ./_verdict-body.mts",
      "scripts/github/_gate-finding-surface.mts -> @dev-loops/core/github/pr-reads",
    ],
    "surface-markers": ["scripts/github/post-gate-findings.mts -> ./_gate-finding-text.mts"],
    "poster-rest": ["scripts/github/upsert-checkpoint-verdict.mts -> ./_verdict-body.mts"],
    merge: [
      "scripts/github/merge-pr.mjs -> ./_patch-id.mts",
      "scripts/loop/resolve-dev-loop-startup.mts -> ./_retrospective-checkpoint.mts",
    ],
    "size-decision": ["scripts/loop/check-size-budget.mts -> @dev-loops/core/analysis/diff-analyzer"],
    "none named": [
      "extension/index.ts -> ./sync-packaged-agents.ts",
      "extension/post-merge-update.ts -> @dev-loops/core/loop/bash-command-classify",
      "extension/sync-packaged-agents.ts -> ../scripts/lib/pi-agent-render.mts",
      "packages/core/src/claude/hook-decisions.mjs -> ../loop/bash-gate-decisions.mjs",
      "packages/core/src/config/config.mts -> ../analysis/change-classifier.mts",
      "packages/core/src/github/ask-merge-approval.mjs -> ./ask-question-texts.mjs",
      "packages/core/src/github/ask-merge-approval.mjs -> ./merge-owner-grant.mjs",
      "packages/core/src/github/closing-ref-guard.mts -> ../loop/issue-refinement-artifact.mts",
      "packages/core/src/loop/async-start-contract.mts -> ./run-context.mjs",
      "packages/core/src/loop/gate-evidence-reconcile.mts -> ./copilot-ci-status.mts",
      ["packages/core/src/loop/gate-fanin.mts -> ./finding.mts", 2],
      "packages/core/src/loop/pr-gate-coordination.mts -> ./gate-actions.mts",
      "packages/core/src/loop/pr-gate-coordination.mts -> ./gate-remedies.mts",
      "packages/core/src/loop/public-dev-loop-routing.mts -> ./public-dev-loop-routing-contract.mts",
      "packages/core/src/loop/public-dev-loop-routing.mts -> ./retrospective-checkpoint.mts",
      "packages/core/src/loop/queue-board-sync.mts -> ../projects/board-columns.mts",
      "packages/core/src/loop/run-context.mjs -> ./harness-detect.mjs",
      "packages/core/src/projects/queue-board-access.mts -> ../github/board-transport.mts",
      "packages/core/src/projects/queue-board-access.mts -> ./board-access.mts",
      ["packages/core/src/projects/resolve-project.mts -> ./board-access.mts", 2],
      "scripts/docs/validate-decision-records.mts -> ../lib/_doc-git-client.mts",
      "scripts/github/_copilot-body-disposition.mts -> @dev-loops/core/github/copilot-body-disposition-marker",
      "scripts/github/_work-order-protocol.mts -> @dev-loops/core/loop/review-dispatch-plan",
      "scripts/github/_work-order-protocol.mts -> @dev-loops/core/loop/work-order-digest",
      "scripts/github/detect-checkpoint-evidence.mts -> ./head-declared-keys-schema.mts",
      "scripts/github/detect-checkpoint-evidence.mts -> @dev-loops/core/config",
      "scripts/github/emit-fanout-dispatch.mts -> ./_work-order-protocol.mts",
      "scripts/github/reply-resolve-review-thread.mts -> ./_review-thread-mutations.mts",
      "scripts/github/resolve-angle-carry-forward.mts -> ../lib/git-delta.mts",
      "scripts/github/write-gate-findings-log.mts -> ./_gate-artifact-paths.mts",
      "scripts/lib/repo-root.mts -> @dev-loops/core/loop/git-env",
      "scripts/loop/_repo-root-resolver.mts -> ../lib/repo-root.mts",
      "scripts/loop/inspect-run-viewer.mts -> ./inspect-run-viewer/cli.mts",
      "scripts/loop/inspect-run-viewer.mts -> ./inspect-run-viewer/listener.mts",
      "scripts/loop/inspect-run-viewer.mts -> ./inspect-run-viewer/rendering.mts",
      "scripts/loop/inspect-run-viewer.mts -> ./inspect-run-viewer/server.mts",
      "scripts/loop/inspect-run-viewer/cli.mts -> ./constants.mts",
      "scripts/loop/inspect-run-viewer/rendering.mts -> ./run-state.mts",
      "scripts/loop/inspect-run-viewer/rendering.mts -> ./shared.mts",
      "scripts/projects/_resolve-project.mts -> @dev-loops/core/projects/resolve-project",
      "scripts/projects/archive-done-items.mts -> ./_resolve-project.mts",
      "scripts/projects/ensure-queue-board.mts -> ./_resolve-project.mts",
      "scripts/projects/list-queue-items.mts -> @dev-loops/core/projects/list-queue-items",
      "scripts/refine/_refine-helpers.mts -> @dev-loops/core/loop/markdown-sections",
      "skills/dev-loop/scripts/log-bash-exit-1.mjs -> @dev-loops/core/bash-exit-one",
      "skills/dev-loop/scripts/phase-files.mjs -> @dev-loops/core/loop/phase-files",
    ],
  },
};

/** One message for each site of a key above its listed count, and one for each row above its found count. */
function check(rule, graph, listed = {}, root = REPO) {
  const rows = new Map(Object.entries(listed).flatMap(([slice, list]) => list.map((row) => {
    const [key, count] = [row].flat();
    return [key, { slice, count: count ?? 1 }];
  })));
  const scanned = INSTALL_RULES.has(rule) ? graph : new Map([...graph].filter(([, info]) => !info.generated));
  const found = Map.groupBy(RULES[rule].breaches(scanned, root), ({ key }) => key);
  const messages = [];
  for (const [key, sites] of found) {
    const count = rows.get(key)?.count ?? 0;
    // Which of the sites is new is unknown, so each one is named.
    if (sites.length > count) messages.push(...sites.map(({ file, line }) => `${file}:${line}: ${rule}: allowed: ${RULES[rule].allowed} (${JSON.stringify(key)}: ${sites.length} found, ${count} listed)`));
  }
  for (const [key, { slice, count }] of rows) {
    const left = found.get(key)?.length ?? 0;
    if (left < count) messages.push(`${rule}: ${left ? `lower the count of the row ${JSON.stringify(key)} to ${left}` : `delete the row ${JSON.stringify(key)}, the breach is gone`} (slice ${slice})`);
  }
  return messages.sort();
}

const GRAPH = buildGraph(REPO);

for (const rule of Object.keys(RULES)) {
  test(`import rule ${rule}: the breaches are the listed ones`, () => {
    assert.deepEqual(check(rule, GRAPH, LISTED[rule]), []);
  });
}

test("the optional peers are declared as optional peerDependencies, not runtime dependencies", () => {
  for (const required of ["@playwright/test", "@axe-core/playwright"]) assert.ok(OPTIONAL_PEERS.includes(required), required);
  for (const peer of OPTIONAL_PEERS) {
    assert.ok(PKG.peerDependencies?.[peer] && !PKG.dependencies?.[peer], peer);
  }
});

// One violation for each row, with the file and line that the message must name.
const PLANTED = {
  core: { "packages/core/src/a.mts": 'import "../../../scripts/x.mts";' },
  "gh-wire": { "packages/gh-wire/src/a.ts": 'export * from "@dev-loops/core/config";' },
  "package-root": { "packages/core/src/b.mts": 'const lazy = () => import("../../gh-wire/src/gh.ts");' },
  shipped: { "skills/a.mjs": 'import "../test/helper.mjs";' },
  "optional-peer": { "scripts/peer.mts": 'import { webkit } from "@playwright/test";' },
  "declared-package": { "scripts/bare.mts": 'import { x } from "not-declared";' },
  "core-entry": { "lib/a.mts": 'import "../packages/core/src/y.mts";' },
  "pi-adapter": { "extension/a.ts": "import '@earendil-works/pi-tui';" },
  "no-cli": { "scripts/a.mts": 'import "../cli/index.mjs";' },
  "scripts-lib": { "scripts/lib/a.mts": 'import "../loop/x.mts";' },
  "library-command": { "scripts/github/_lib.mts": 'import "./command.mts";', "scripts/github/command.mts": "isDirectCliRun(import.meta.url);" },
  "context-writer": { "scripts/github/b.mts": 'import "./write-gate-context.mjs";', "scripts/github/write-gate-context.mts": "" },
  cycle: { "scripts/c.mts": 'import "./d.mts";', "scripts/d.mts": 'import "./c.mts";' },
  pure: { "scripts/lib/head-sha.mts": 'import "./clock.mts";', "scripts/lib/clock.mts": "const now = () => Date.now();" },
  "git-env": {
    "scripts/e.mts": 'execFileSync("git", ["status"], { env: process.env });',
    ".claude/hooks/hand.mjs": 'execFileSync("git", ["status"]);',
    ".claude/hooks/copy.mjs": '// GENERATED from x.mjs\nexecFileSync("git", ["status"]);',
  },
  "re-export": { "scripts/f.mts": 'export { x } from "./g.mts";' },
};

test("a planted violation of each row is reported with file, line, rule and the allowed target", () =>
  withFiles(Object.assign({}, ...Object.values(PLANTED)), (root) => {
    const graph = buildGraph(root);
    assert.deepEqual(Object.keys(PLANTED), Object.keys(RULES));
    for (const [rule, files] of Object.entries(PLANTED)) {
      const messages = check(rule, graph, {}, root);
      for (const file of Object.keys(files).slice(0, rule === "cycle" ? 2 : 1)) {
        const named = rule === "pure" ? "scripts/lib/clock.mts" : file;
        assert.ok(messages.some((message) => message.startsWith(`${named}:1: ${rule}: allowed: ${RULES[rule].allowed}`)), `${rule}: ${messages.join("; ")}`);
      }
    }
    // A hand-written hook is a source; a generated copy is not.
    const hooks = check("git-env", graph, {}, root).filter((message) => message.startsWith(".claude/"));
    assert.deepEqual(hooks.map((message) => message.split(":")[0]), [".claude/hooks/hand.mjs"]);
  }));

test("each form of a breach is read from the graph", () =>
  withFiles({
    "scripts/lib/head-sha.mts": [
      'import { readFileSync } from "node:fs";',
      "let calls = 0;",
      "const cache = new Map();",
      "export const read = (env = process.env) => [env, new Date()];",
      "export const again = () => [process.env, Date(), { process: 1 }.process];",
      'const fs = require("fs");',
      'import cp = require("node:child_process");',
      'import { type P } from "node:process";',
      "export const home = () => globalThis.process.env.HOME;",
      "export const host = () => ({ process });",
      "export const user = () => Bun.env.HOME;",
      "const typed = [] as string[];",
      "const listed = new Map([]);",
      "const generic = new Map<string, () => void>();",
      'const LABELS = ["a"] as const;',
      'const TABLE = new Map([["a", 1]]);',
      'import { env } from "bun";',
      'import { Database } from "bun:sqlite";',
      "export const meta = () => import.meta.env.HOME;",
      "export const here = () => import.meta.url;",
      "const counter = { calls: 0 };",
      "export const next = () => ++counter.calls;",
      "const table = { a: 1 };",
      "export const put = (value) => { table.a = value; };",
      'const seen = new Set(["a"]);',
      "export const mark = (value) => seen.add(value);",
      "const dropped = { a: { b: 1 } };",
      "export const drop = () => delete dropped.a.b;",
      'export const get = () => TABLE.get("a");',
      'export const own = () => { const LABELS = ["b"]; LABELS.push("c"); return LABELS; };',
      'import { homedir } from "node:os";',
      'import { performance as clock } from "node:perf_hooks";',
      'import { DatabaseSync } from "node:sqlite";',
      'import { createHash } from "node:crypto";',
    ].join("\n"),
    "packages/core/src/a.mts": [
      'import "./b.mts";',
      'import "zod";',
      'const lazy = () => import("scripts/projects/move-queue-item.mts");',
      'const data = () => import("schemas/x.json");',
      'type X = import("../../../scripts/x.mts").Y;',
      'type M = typeof import("../../../scripts/x.mts");',
      'type Z = import("zod").ZodType;',
    ].join("\n"),
    "scripts/loop/entry.mts": 'import "./inspect-run-viewer/vendor/mermaid.min.js";',
    "scripts/z.mts": [
      'import * as gh from "./gh.mts";',
      'import dh from "./dh.mts";',
      "export { gh, dh };",
    ].join("\n"),
    "scripts/scope-name.mts": 'function f() { const env = gitEnvNoDirOverrides(); use(env); execFileSync("git", ["status"], { env: process.env }); }',
    "extension/pi-extension-adapter.ts": 'export type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
    // A name resolves in its own scope, in both orders.
    "scripts/scope-ok.mts": [
      'function a() { const env = gitEnvNoDirOverrides(); execFileSync("git", ["status"], { env }); }',
      "function b(env = process.env) { return env; }",
    ].join("\n"),
    "scripts/scope-default.mts": [
      'function a(env = process.env) { execFileSync("git", ["status"], { env }); }',
      "function b() { const env = gitEnvNoDirOverrides(); return env; }",
    ].join("\n"),
    "scripts/scope-param.mts": [
      'function a({ env }) { execFileSync("git", ["status"], { env }); }',
      "function b() { const env = gitEnvNoDirOverrides(); return env; }",
    ].join("\n"),
    "scripts/shell-ok.mts": [
      'exec("git rev-parse HEAD", { env: gitEnvNoDirOverrides() });',
      'execSync("git status", { env: gitEnvNoDirOverrides() });',
      'execFileSync("git", ["log"], { env: gitEnvNoDirOverrides() });',
      'runCommand({ command: "git worktree list", cwd, env: gitEnvNoDirOverrides() });',
    ].join("\n"),
    "scripts/shell-bad.mts": [
      'exec("git rev-parse HEAD", { timeout: 5000 });',
      'runCommand({ command: "git worktree list", cwd });',
    ].join("\n"),
    "scripts/x.mts": [
      'import { a } from "./y.mts";',
      "export { a };",
      "const OPTIONS = { env: gitEnvNoDirOverrides() };",
      'execFileSync("git", ["log"], OPTIONS);',
      'runChild(gitCommand, ["log"], env);',
      'import type { W } from "./write-gate-context.mts";',
      "export const b = a;",
      'exec("git rev-parse HEAD");',
      "exec(`git -C ${dir} status`);",
    ].join("\n"),
    "scripts/_lib.mts": ["one", "two", "three", "four", "five", "six", "seven"].map((name) => `import "./${name}.mts";`).join("\n"),
    "scripts/five.mts": 'process.stdout.write("true\\n");',
    "scripts/six.mts": 'report("U1", {}, []);',
    "scripts/seven.mts": 'export const print = () => {\n  process.stdout.write("x");\n};',
    "scripts/one.mts": "if (import.meta.main) run();",
    "scripts/two.mts": "if (isEntryScript(x)) run();",
    "scripts/three.mts": "main().catch(fail);",
    "scripts/four.mts": "const [a] = process.argv.slice(2);",
  }, (root) => {
    const graph = buildGraph(root);
    const keys = (rule) => RULES[rule].breaches(graph, root).map(({ key }) => key);
    assert.deepEqual(keys("pure"), [
      "scripts/lib/head-sha.mts -> node:fs",
      "scripts/lib/head-sha.mts -> node:process",
      "scripts/lib/head-sha.mts -> bun",
      "scripts/lib/head-sha.mts -> bun:sqlite",
      "scripts/lib/head-sha.mts -> node:os",
      "scripts/lib/head-sha.mts -> node:perf_hooks",
      "scripts/lib/head-sha.mts -> node:sqlite",
      "scripts/lib/head-sha.mts -> fs",
      "scripts/lib/head-sha.mts -> node:child_process",
      "scripts/lib/head-sha.mts reads process.env",
      "scripts/lib/head-sha.mts reads new Date()",
      "scripts/lib/head-sha.mts reads process.env",
      "scripts/lib/head-sha.mts reads Date()",
      "scripts/lib/head-sha.mts reads globalThis.process",
      "scripts/lib/head-sha.mts reads process",
      "scripts/lib/head-sha.mts reads Bun.env",
      "scripts/lib/head-sha.mts reads import.meta.env",
      "scripts/lib/head-sha.mts holds calls",
      "scripts/lib/head-sha.mts holds cache",
      "scripts/lib/head-sha.mts holds typed",
      "scripts/lib/head-sha.mts holds listed",
      "scripts/lib/head-sha.mts holds generic",
      "scripts/lib/head-sha.mts holds counter",
      "scripts/lib/head-sha.mts holds table",
      "scripts/lib/head-sha.mts holds seen",
      "scripts/lib/head-sha.mts holds dropped",
    ]);
    assert.deepEqual(keys("package-root"), ["packages/core/src/a.mts -> scripts/projects/move-queue-item.mts", "packages/core/src/a.mts -> schemas/x.json", "packages/core/src/a.mts -> scripts/x.mts", "packages/core/src/a.mts -> scripts/x.mts"]);
    assert.deepEqual(keys("shipped"), ["scripts/loop/entry.mts -> scripts/loop/inspect-run-viewer/vendor/mermaid.min.js"]);
    assert.deepEqual(keys("re-export").sort(), ["scripts/x.mts -> ./y.mts", "scripts/x.mts -> ./y.mts", "scripts/z.mts -> ./dh.mts", "scripts/z.mts -> ./gh.mts"]);
    assert.deepEqual(keys("git-env").sort(), ["scripts/scope-default.mts", "scripts/scope-name.mts", "scripts/scope-param.mts", "scripts/shell-bad.mts", "scripts/shell-bad.mts", "scripts/x.mts", "scripts/x.mts", "scripts/x.mts"]);
    assert.deepEqual(keys("library-command"), ["one", "two", "three", "four", "five", "six"].map((name) => `scripts/_lib.mts -> scripts/${name}.mts`));
  }));

test("each pure module of the list is in the graph", () => {
  assert.deepEqual(PURE.filter((file) => !GRAPH.has(file)), []);
});

test("the scan reads the shipped hooks and refuses a files entry that would hide a folder", () => {
  assert.ok(GRAPH.has(".claude/hooks/loop-board.mjs"));
  assert.throws(() => shippedFolders(REPO, ["scripts/**"]), /glob/u);
  assert.throws(() => shippedFolders(REPO, ["scripts"]), /folder/u);
  assert.throws(() => shippedFolders(REPO, ["README.md/"]), /folder/u);
});

test("a listed breach that is gone fails with the instruction to delete the row", () => {
  assert.deepEqual(check("core", new Map(), { "none named": ["a -> b"] }), ['core: delete the row "a -> b", the breach is gone (slice none named)']);
});
