/** Deterministic execution-context projection of a spec body and planned paths. */
import { execFile } from "node:child_process";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { detectAcDodMatrix, readNonGoalItems } from "@dev-loops/core/loop/issue-refinement-artifact";
import { extractSection, stripFencedCode } from "@dev-loops/core/loop/markdown-sections";
import {
  RULE_ID_CITATION_RE,
  extractRuleDefinitions,
  ruleOwnerIndex,
} from "../docs/validate-rule-ownership.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { CONTRACT_DOC_RE, DEVLOOPS_CONFIG_PATHS, GATE_CONFIG_PATH } from "./check-adr-tripwire.mjs";
import { citedAdrNumbers, indexDecisionRecords, inForceAmenders, loadKnownRuleIds } from "./spec-lint.mjs";

const INVENTORY_CHAR_LIMIT = 2000;
const IMPORTERS_LIMIT = 50;


const SOURCE_FILE_RE = /\.(?:mjs|cjs|js|ts)$/u;
const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const EXPORT_DECL_RE = /^export\s+(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/gmu;
const EXPORT_LIST_RE = /^export\s*(?:type\s*)?\{([^}]*)\}/gmu;
// A string literal is an import specifier only when the code just before it is import syntax.
const IMPORT_PREFIX_RE = /(?:\bfrom|\bimport\s*\(?|\brequire\s*\(\s*)\s*$/u;

/** Relative specifiers named by real import/export/require syntax; comments, other strings and templates are skipped. */
function relativeSpecifiers(source) {
  const specifiers = [];
  let code = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      code += " ";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== ch && (ch === "`" || source[j] !== "\n")) j += source[j] === "\\" ? 2 : 1;
      const text = source.slice(i + 1, j);
      if (ch !== "`" && text.startsWith(".") && IMPORT_PREFIX_RE.test(code)) specifiers.push(text);
      code += '""';
      i = j + 1;
    } else {
      code += ch;
      i += 1;
    }
  }
  return specifiers;
}
const execFileAsync = promisify(execFile);

const ADR_NEED_UNSTATED = "unstated";
// Repo-relative path citation, including an ./-prefixed extensionless entry
// (./LICENSE). A token never ends on a dot, so sentence punctuation stays out. Leading
// colon/slash boundaries exclude URL path segments; a trailing colon only
// excludes a URL scheme when followed by a slash, not prose or file:line cites.
// Every candidate still requires existence and containment before it is claimed.
const PATH_CANDIDATE_RE = new RegExp(
  `(?<![\\w./:-])((?:\\.\\/)?(?:[A-Za-z0-9._-]+\\/)*[A-Za-z0-9._-]*[A-Za-z0-9_-]\\/?)(?![\\w/-]|:\\/)`,
  "gu",
);
const PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;
const MARKDOWN_FILE_RE = /\.(?:md|mdx)$/iu;
// A `file:line[:col]` citation is not a path; the body reader accepts that form
// for paths it resolves, while a declared path has to name the file itself.
const FILE_LINE_SUFFIX_RE = /:\d+(?::\d+)?$/u;
const RECORD_TITLE_RE = /^#\s+(?:\d{4,}\.\s*)?(.*\S)\s*$/mu;
const DEVLOOPS_CONFIG_PATH_SET = new Set(DEVLOOPS_CONFIG_PATHS);

function isMissing(error) {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "ENAMETOOLONG";
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

/**
 * A `--paths` value must stay inside the repository: an absolute path or a `..`
 * segment can name a file outside `--repo-root`, so it is a usage error rather
 * than an unresolved path.
 */
function normalizeDeclaredPath(raw) {
  const shown = String(raw).trim();
  const value = shown.replace(/\\/gu, "/");
  // Absolute forms are rejected AFTER backslash normalization: a UNC path
  // (\\server\share\x -> //server/share/x) would otherwise be rewritten into a
  // silent repo-relative path instead of the documented usage error.
  if (value.startsWith("/") || /^[A-Za-z]:\//u.test(value)) {
    throw Object.assign(
      new Error(`--paths entry must be a repo-relative path without ".." segments: ${shown}`),
      { exitCode: 1 },
    );
  }
  const segments = value.split("/");
  if (segments.includes("..")) {
    throw Object.assign(
      new Error(`--paths entry must be a repo-relative path without ".." segments: ${shown}`),
      { exitCode: 1 },
    );
  }
  if (FILE_LINE_SUFFIX_RE.test(value)) {
    throw Object.assign(
      new Error(`--paths entry must be a repo-relative path without ".." segments or a file:line citation: ${shown}`),
      { exitCode: 1 },
    );
  }
  const normalized = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  // A path that normalizes to nothing names no file, so it is a usage error
  // rather than a silently dropped input the caller never sees again.
  if (normalized === "") {
    throw Object.assign(
      new Error(`--paths entry must be a repo-relative path that names a path inside the repository: ${shown}`),
      { exitCode: 1 },
    );
  }
  return normalized;
}

/** A file extension is one of the three path-shape signals, next to a slash and
 * an explicit `./` prefix. */
const EXTENSION_RE = /\.[A-Za-z0-9]+$/u;

/** Path citations in the body. A bare extensionless token is ordinary prose
 * ("docs", "test", "suite") far more often than it is a path, so a token needs
 * a path-shape signal before it is even a candidate; it is then claimed only when
 * it resolves under `--repo-root` with exactly those on-disk entry names. */
function citedPathCandidates(body) {
  const candidates = new Set();
  for (const [raw] of body.matchAll(PATH_CANDIDATE_RE)) {
    const explicit = raw.startsWith("./");
    // One trailing "/" spells a directory citation the way `--paths` accepts it;
    // it is a path-shape signal and is stripped before resolution.
    const token = (explicit ? raw.slice(2) : raw).replace(/\/$/u, "");
    if (token === "" || token.includes(":")) continue;
    if (!explicit && !raw.includes("/") && !EXTENSION_RE.test(token)) continue;
    if (!token.split("/").every((segment) => PATH_SEGMENT_RE.test(segment) && segment !== "." && segment !== "..")) continue;
    candidates.add(token);
  }
  return [...candidates];
}

/**
 * Resolve one repo-relative path, and report whether its real target is still
 * inside the repository: a symlinked path can pass the syntactic check and
 * still point outside `--repo-root`, so containment is decided on the resolved
 * target, not on the string.
 */
async function pathKind(repoRoot, rootReal, relPath) {
  const target = path.join(repoRoot, ...relPath.split("/"));
  const info = await stat(target).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!info) return null;
  const real = await realpath(target).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (real === null) return null;
  const inside = real === rootReal || real.startsWith(rootReal + path.sep);
  return { kind: info.isDirectory() ? "directory" : "file", inside };
}

/**
 * Whether every segment of `relPath` matches its on-disk entry name exactly.
 * `stat` resolves case-insensitively on a case-insensitive volume, so without
 * this check the host filesystem decides which body tokens enter `touchedPaths`
 * and the same body and tree stop producing byte-identical output across a macOS
 * and a Linux checkout root.
 */
async function entryNamesMatch(repoRoot, relPath) {
  let dir = repoRoot;
  for (const segment of relPath.split("/")) {
    const names = await readdir(dir).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!names || !names.includes(segment)) return false;
    dir = path.join(dir, segment);
  }
  return true;
}

async function readTextOrNull(file) {
  return readFile(file, "utf8").catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
}

const matchesAdrTripwire = (relPath) =>
  CONTRACT_DOC_RE.test(relPath) || relPath === GATE_CONFIG_PATH || DEVLOOPS_CONFIG_PATH_SET.has(relPath);

const PATH_TOKEN_ESCAPE_RE = /[.*+?^${}()|[\]\\]/gu;

/**
 * Whether a record's text NAMES a touched path as a path token. An unbounded
 * `text.includes(relPath)` also claims a record that merely mentions a longer
 * path (`src/a.mjs.bak` for a touched `src/a.mjs`), so both edges are bounded,
 * and a directory only counts when the text spells it with its trailing slash.
 */
function namesTouchedPath(text, relPath, kind) {
  const token = kind === "directory" ? `${relPath}/` : relPath;
  const escaped = token.replace(PATH_TOKEN_ESCAPE_RE, "\\$&");
  // Link destinations are excluded from the raw scan: `[f](src/a.mjs)` points
  // at docs/decisions/src/a.mjs and is resolved only by the branch below.
  const linkRe = /\]\(\s*(?:<([^<>\n]+)>|([^\s)]+))(?:\s+["'][^"'\n]*["'])?\s*\)/gu;
  if (new RegExp(`(?<![\\w/.-])${escaped}(?![\\w/-])(?!\\.[\\w/-])`, "u").test(text.replace(linkRe, "]()"))) return true;

  // Markdown destinations name files relative to the ADR (docs/decisions), not
  // the repository root. Resolve them rather than loosening the token boundary:
  // ../src/a.mjs and ../../src/a.mjs.bak must not claim src/a.mjs.
  for (const [, angled, plain] of text.matchAll(linkRe)) {
    const destination = (angled ?? plain).split(/[?#]/u)[0];
    if (!destination || /^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/)/u.test(destination)) continue;
    if (kind === "directory" && !destination.endsWith("/")) continue;
    const normalized = path.posix.normalize(path.posix.join("docs/decisions", destination));
    if (normalized.replace(/\/$/u, "") === relPath) return true;
  }
  return false;
}

function exportedNames(source) {
  const names = new Set();
  for (const [, name] of source.matchAll(EXPORT_DECL_RE)) names.add(name);
  for (const [, list] of source.matchAll(EXPORT_LIST_RE)) {
    const cleaned = list.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/[^\n]*/gu, " ");
    for (const item of cleaned.split(",")) {
      const name = item.trim().replace(/^type\s+/u, "").split(/\s+as\s+/u).pop();
      if (name && name !== "default" && /^[A-Za-z_$][\w$]*$/u.test(name)) names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * Tracked source files (`files`) and `.github/workflows` files (`workflows`),
 * from one offline `git ls-files`. The inventory reads `files`; the importers
 * read both. The list matches names case-exactly, holds no
 * untracked or ignored file and keeps an entry only when its fully resolved real
 * path is a file under the root (so nothing beneath a directory symlink that
 * leaves the root is read), so two checkouts of one commit agree. GIT_CEILING_DIRECTORIES stops git from
 * discovering an enclosing repository when --repo-root is a nested non-git directory.
 */
async function trackedSourceFiles(root, rootReal) {
  let stdout;
  try {
    const env = { ...gitEnvNoDirOverrides(), GIT_CEILING_DIRECTORIES: path.dirname(rootReal) };
    ({ stdout } = await execFileAsync("git", ["-C", root, "ls-files", "-z"], { env, maxBuffer: 64 * 1024 * 1024 }));
  } catch {
    // Fixed text keeps the brief byte-identical across checkout roots.
    return { files: null, error: "git ls-files failed under --repo-root (not a git work tree, or git is unavailable)" };
  }
  // A filesystem error on a tracked entry is a runtime error (exit 2), not a git failure.
  const files = [];
  const workflows = [];
  for (const file of stdout.split("\0").filter((entry) => SOURCE_FILE_RE.test(entry) || WORKFLOW_FILE_RE.test(entry)).sort()) {
    // An entry counts only when its real path (every path component resolved) is a
    // file inside the root; a gitlink, directory or missing entry is skipped.
    const target = path.join(root, ...file.split("/"));
    const real = await realpath(target).catch((error) => {
      if (isMissing(error) || error?.code === "ELOOP") return null;
      throw error;
    });
    if (real === null || !real.startsWith(rootReal + path.sep) || !(await stat(real)).isFile()) continue;
    (SOURCE_FILE_RE.test(file) ? files : workflows).push(file);
  }
  return { files, workflows };
}

/** Exported names of the tracked source modules beside each touched path and in scripts/lib/. */
async function helperInventory(root, touchedPaths, resolved, tracked) {
  if (tracked === null) return { modules: [], overflowModules: [] };
  const dirs = new Set(["scripts/lib"]);
  for (const relPath of touchedPaths) {
    const dir = resolved.get(relPath) === "directory" ? relPath : path.posix.dirname(relPath);
    dirs.add(dir === "." ? "" : dir);
  }
  const modules = [];
  for (const file of tracked) {
    const dir = path.posix.dirname(file);
    if (!dirs.has(dir === "." ? "" : dir)) continue;
    modules.push(file);
  }
  const inline = [];
  const overflowModules = [];
  // Budget = all inline names joined with commas, separators between modules included.
  const inlineNames = [];
  for (const modulePath of sortedUnique(modules)) {
    const source = await readTextOrNull(path.join(root, ...modulePath.split("/")));
    if (source == null) continue;
    const exports = exportedNames(source);
    if ([...inlineNames, ...exports].join(",").length > INVENTORY_CHAR_LIMIT || overflowModules.length > 0) overflowModules.push(modulePath);
    else {
      inlineNames.push(...exports);
      inline.push({ path: modulePath, exports });
    }
  }
  return { modules: inline, overflowModules };
}

/** Paths a relative specifier can name: as is, with an extension, as a directory index, or (TypeScript importers only) a .js specifier for a .ts file. */
function specifierCandidates(joined, importerIsTs) {
  const exts = importerIsTs ? ["mjs", "cjs", "js", "ts"] : ["mjs", "cjs", "js"];
  const candidates = [joined, ...exts.map((ext) => `${joined}.${ext}`), ...exts.map((ext) => `${joined}/index.${ext}`)];
  if (importerIsTs && joined.endsWith(".js")) candidates.push(`${joined.slice(0, -3)}.ts`);
  return candidates;
}

/**
 * Whether source names a repo-relative path as a token: `<path>.bak` and `<path>x` do not count.
 * Accepted prefixes, source reader: `./`, `../`, `${ROOT}/` and `${{ ... }}/`; `packages/core/<path>` is rejected.
 * Accepted prefixes, workflow reader: the same, plus directory segments (`trusted/<path>`).
 */
function namesRepoPath(source, relPath, isWorkflow) {
  const escaped = relPath.replace(PATH_TOKEN_ESCAPE_RE, "\\$&");
  // The token starts at a boundary (not inside a longer name such as `backup.scripts/x.mjs`), after an optional `./`, `../` or `${ROOT}/` prefix.
  // A workflow runs a script from a checkout prefix (`trusted/scripts/x.mjs`), so only workflows accept directory segments before the path.
  const dirs = isWorkflow ? "(?:[\\w.-]+/)*" : "";
  const prefix = `(?:(?:\\.{1,2}/)+|\\$\\{\\{[^}]*\\}\\}/|\\$\\{[^}]*\\}/)?${dirs}`;
  return new RegExp(`(?<![\\p{L}\\p{N}_.\\-~/])${prefix}${escaped}(?![\\p{L}\\p{N}_\\-/~])(?!\\.[\\p{L}\\p{N}_/\\-])`, "u").test(source);
}

/** Tracked files that import (by relative specifier) or name (by repo-relative path, in a source or workflow file) each existing touched source module. */
async function importersByModule(root, touchedPaths, resolved, tracked, workflows) {
  if (tracked === null) return null;
  const targets = touchedPaths.filter((relPath) => resolved.get(relPath) === "file" && SOURCE_FILE_RE.test(relPath));
  if (targets.length === 0) return {};
  const found = new Map(targets.map((target) => [target, []]));
  for (const file of [...tracked, ...workflows].sort()) {
    const source = await readTextOrNull(path.join(root, ...file.split("/")));
    if (source == null) continue;
    // A string-path reader names the module by its repo-relative path (registry, workflow step).
    for (const [target, hit] of found) if (file !== target && namesRepoPath(source, target, WORKFLOW_FILE_RE.test(file)) && !hit.includes(file)) hit.push(file);
    if (!SOURCE_FILE_RE.test(file)) continue;
    for (const specifier of relativeSpecifiers(source)) {
      const resolvedSpecifier = path.posix.join(path.posix.dirname(file), specifier);
      for (const candidate of specifierCandidates(resolvedSpecifier, file.endsWith(".ts"))) {
        const hit = found.get(candidate);
        if (hit && file !== candidate && !hit.includes(file)) hit.push(file);
      }
    }
  }
  return Object.fromEntries(targets.map((target) => {
    const files = found.get(target);
    return [target, files.length > IMPORTERS_LIMIT ? { files: files.slice(0, IMPORTERS_LIMIT), importersTruncated: true } : { files }];
  }));
}

/** Project the referenced spec and declared touch set using repository files only. */
export async function buildImplementationBrief({ body = "", repoRoot = process.cwd(), paths = [] } = {}) {
  const root = path.resolve(repoRoot);
  const rootInfo = await stat(root).catch((error) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!rootInfo?.isDirectory()) {
    throw Object.assign(new Error(`--repo-root ${root} is not an existing directory`), { exitCode: 1 });
  }

  const declared = [];
  for (const raw of paths) {
    declared.push(normalizeDeclaredPath(raw));
  }

  const rootReal = await realpath(root);

  // Declared paths are validated: a declared path that does not resolve is
  // reported so the caller can correct the touch set, and one whose real target
  // leaves the repository is a usage error. A body citation is only claimed
  // when it resolves inside the root, so prose that looks path-shaped stays out
  // of both lists instead of becoming noise.
  const resolved = new Map();
  const unresolved = [];
  for (const candidate of declared) {
    if (resolved.has(candidate)) continue;
    const found = await pathKind(root, rootReal, candidate);
    if (!found) unresolved.push(candidate);
    else if (!(await entryNamesMatch(root, candidate))) {
      // A wrong-case path resolves on a case-insensitive volume only; report it
      // as unresolved before containment so every host emits the same bytes and
      // exit code.
      unresolved.push(candidate);
    } else if (!found.inside) {
      throw Object.assign(new Error(`--paths entry resolves outside --repo-root: ${candidate}`), { exitCode: 1 });
    } else resolved.set(candidate, found.kind);
  }
  for (const candidate of citedPathCandidates(body)) {
    if (resolved.has(candidate) || unresolved.includes(candidate)) continue;
    const found = await pathKind(root, rootReal, candidate);
    if (!found?.inside) continue;
    if (!(await entryNamesMatch(root, candidate))) continue;
    resolved.set(candidate, found.kind);
  }
  // A declared path is a touched path whether or not it exists yet: the spec's
  // touch set is `--paths` plus existing body citations, so a planned new file
  // must still reach the rule/ADR/tripwire projection. `unresolvedPaths` stays
  // the additional not-found marker.
  const touchedPaths = sortedUnique([...declared, ...resolved.keys()]);

  // A missing matrix is a spec finding, not a tool failure: the exit code stays 0.
  const detection = detectAcDodMatrix(body);
  const matrix = detection.valid ? detection.rows : null;
  const findings = detection.valid ? [] : [{ kind: "missing_ac_dod_matrix", reason: detection.reason }];

  // Registered rule IDs the work will meet: cited by the spec, or defined/cited
  // in a touched file. Registry ownership stays with required-rules.json.
  const registry = await loadKnownRuleIds(root);
  // Root-independent reason: the brief's output must not carry a checkout path.
  if (registry.skipped) findings.push({ kind: "missing_rule_registry", reason: "no skills/docs/required-rules.json under --repo-root" });
  const citedRuleIds = new Set();
  if (!registry.skipped) {
    // The brief and `loop spec-lint` must agree on what counts as a citation:
    // both read prose through the SAME fence-stripping helper, so an ID that
    // only appears inside a fenced example is not reported as cited.
    for (const [token] of stripFencedCode(body).matchAll(RULE_ID_CITATION_RE)) {
      if (registry.ids.has(token)) citedRuleIds.add(token);
    }
    for (const [relPath, kind] of resolved) {
      // The registry lists every registered ID; counting it as a citing file would bury the relevant ones.
      if (kind !== "file" || relPath === "skills/docs/required-rules.json") continue;
      const content = await readTextOrNull(path.join(root, ...relPath.split("/")));
      if (content == null) continue;
      for (const definition of extractRuleDefinitions(content, relPath)) {
        if (registry.ids.has(definition.id)) citedRuleIds.add(definition.id);
      }
      const prose = MARKDOWN_FILE_RE.test(relPath) ? stripFencedCode(content) : content;
      for (const [token] of prose.matchAll(RULE_ID_CITATION_RE)) {
        if (registry.ids.has(token)) citedRuleIds.add(token);
      }
    }
  }
  const ruleOwners = citedRuleIds.size > 0 ? await ruleOwnerIndex(root) : new Map();
  const rules = [...citedRuleIds]
    .sort()
    .map((id) => ({ id, doc: ruleOwners.get(id)?.doc ?? null }));

  // ADR surface: cited records plus accepted records whose text names a touched path.
  const records = await indexDecisionRecords(path.join(root, "docs", "decisions"));
  const adrNumbers = new Set(citedAdrNumbers(body));
  if (records) {
    for (const record of records.values()) {
      if (record.state !== "accepted") continue;
      const text = await readTextOrNull(path.join(root, "docs", "decisions", record.file));
      if (text == null) continue;
      if (touchedPaths.some((relPath) => namesTouchedPath(text, relPath, resolved.get(relPath) ?? null))) adrNumbers.add(record.id);
    }
  } else {
    // No record index resolves no citation at all, so the empty ADR list is
    // reported instead of looking like a spec that cites no decision.
    findings.push({ kind: "missing_decision_records", reason: "no docs/decisions directory under --repo-root" });
  }
  const titles = new Map();
  const recordRef = async (id) => {
    const record = records?.get(id);
    if (!record) return null;
    if (!titles.has(id)) {
      const text = await readTextOrNull(path.join(root, "docs", "decisions", record.file));
      titles.set(id, text == null ? null : (RECORD_TITLE_RE.exec(text)?.[1] ?? null));
    }
    return { number: id, title: titles.get(id), path: `docs/decisions/${record.file}` };
  };
  const byNumber = (a, b) => Number(a) - Number(b);
  const adrs = [];
  for (const id of [...adrNumbers].sort(byNumber)) {
    const record = records?.get(id);
    const ref = await recordRef(id);
    if (!ref) {
      // A cited ADR with no record would otherwise vanish with exit 0: the
      // developer sees no decision context and no sign that the citation failed
      // to resolve, which `loop spec-lint` reports as unknown_adr.
      if (records) findings.push({ kind: "missing_adr_record", reason: `no docs/decisions/${id}-*.md record for cited ADR ${id}` });
      continue;
    }
    const amendedBy = [];
    for (const amender of inForceAmenders(id, record, records).sort(byNumber)) {
      const amendment = await recordRef(amender);
      if (amendment) amendedBy.push(amendment);
    }
    adrs.push({ ...ref, amendedBy, supersededBy: record.supersededBy ? await recordRef(record.supersededBy) : null });
  }

  const adrNeed = extractSection(stripFencedCode(body), "ADR need") ?? "";

  const trackedSources = await trackedSourceFiles(root, rootReal);
  if (trackedSources.error) findings.push({ kind: "importers_unavailable", reason: trackedSources.error });

  return {
    matrix,
    nonGoals: readNonGoalItems(body),
    touchedPaths,
    unresolvedPaths: sortedUnique(unresolved),
    rules,
    adrs,
    adrNeed: adrNeed === "" ? ADR_NEED_UNSTATED : adrNeed,
    adrTripwirePaths: touchedPaths.filter(matchesAdrTripwire),
    helperInventory: await helperInventory(root, touchedPaths, resolved, trackedSources.files),
    importers: await importersByModule(root, touchedPaths, resolved, trackedSources.files, trackedSources.workflows),
    findings,
  };
}
