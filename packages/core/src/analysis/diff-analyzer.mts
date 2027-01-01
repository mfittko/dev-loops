/**
 * Diff analysis for dynamic gate angle resolution.
 *
 * T0 file-level classifies files by extension/directory; T1 hunk-level
 * classifies hunks by change type. This module is intentionally pure and
 * side-effect free.
 */

// ---------------------------------------------------------------------------
// T0: File-level analysis
// ---------------------------------------------------------------------------

// Extensionless dotfile configs: static allowlist matched on basename only.
// Runtime-version files like .nvmrc are REJECTED as config: classifying them
// config would carry stale clean verdicts across a runtime bump. Unknown fails
// closed to a full re-review.
const DOTFILE_CONFIG_BASENAMES = new Set([".devloops", ".gitignore", ".gitattributes", ".editorconfig", ".dockerignore"]);

// Size accounting excludes pins; classification still fails closed for review.
export const RUNTIME_PIN_BASENAMES = new Set([".nvmrc", ".node-version", ".ruby-version", ".python-version", ".tool-versions"]);

// Generic classifier tables. Files are classified by principle (broad extension
// tables + directory/basename conventions), not by a bespoke per-language rule.
// A new mainstream language is covered by adding its extension here, not by a new
// branch. Deliberate fail-closed exceptions (`.ruby-version`, `.nvmrc`) are
// absent from every table, so they fall through to "unknown".

// Source extensions across the common languages. A file with one of these is
// executable/product logic → "code".
const CODE_EXTENSIONS = new Set([
  // JS/TS
  ".mjs", ".cjs", ".js", ".jsx", ".ts", ".mts", ".cts", ".tsx",
  // Ruby (source + Rails view templates, which embed control flow / XSS surface)
  ".rb", ".rake", ".erb", ".haml", ".slim", ".jbuilder",
  // Python
  ".py", ".pyi",
  // Go
  ".go",
  // Rust
  ".rs",
  // Java / Kotlin / Scala
  ".java", ".kt", ".kts", ".scala", ".sc",
  // C / C++ / C#
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".cs",
  // PHP / Swift / Elixir / Lua / Dart
  ".php", ".swift", ".ex", ".exs", ".lua", ".dart",
  // Shell
  ".sh", ".bash", ".zsh", ".fish",
]);
// Hand-written web source. Code outside docs/ only: under docs/ these are
// rendered articles/presentations and stay docs.
const WEB_CODE_EXTENSIONS = new Set([".html", ".htm", ".css", ".scss", ".sass", ".less"]);
// Binary/vector assets: zero logic LOC, never carried forward. Outside docs/ only.
const ASSET_EXTENSIONS = new Set([
  ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".eot",
]);
// Basename-only source files (no discriminating extension).
const CODE_BASENAMES = new Set(["Rakefile"]);

/** Every kind that {@link classifyFile} returns. */
export const FILE_KINDS = Object.freeze(["code", "docs", "config", "test", "ci", "asset", "unknown"] as const);

// Data/config/manifest extensions. `.ru` (rackup) and `.gemspec` are Ruby
// packaging surface. `.lock` covers every lockfile (Gemfile.lock, Cargo.lock,
// poetry.lock, yarn.lock, …).
const CONFIG_EXTENSIONS = new Set([
  ".yml", ".yaml", ".json", ".toml", ".ini", ".cfg", ".lock", ".ru", ".gemspec",
]);
// Manifest basenames without a config extension.
const CONFIG_BASENAMES = new Set([
  "Gemfile", "go.mod", "go.sum", "requirements.txt", "pom.xml", "Dockerfile", "Makefile", "CODEOWNERS",
]);

// Prose/documentation extensions.
const DOCS_EXTENSIONS = new Set([".md", ".markdown", ".rst", ".adoc", ".txt"]);
// Extensionless license/notice files.
const DOCS_BASENAME_RE = /^(LICENSE(-.+)?|COPYING|NOTICE|AUTHORS)$/;

// Test conventions. A directory segment named any of these, or a basename token
// (`*_test.*`, `*_spec.*`, `test_*`, `*.test.*`, `*.spec.*`), marks a test file.
const TEST_DIR_SEGMENTS = new Set(["test", "tests", "spec", "specs", "__tests__"]);
const TEST_BASENAME_RE = /(\.test\.|\.spec\.|_test\.|_spec\.|^test_)/;

// Prose surface that arms the required `deslop` gate angle.
// skills/docs/** is excluded via SKILLS_DOCS_EXEMPT_RE: those are normative
// contracts, not prose.
const PROSE_PATH_RE = /^docs\/(articles|presentations)\//;
const NARRATIVE_DOC_RE = /^docs\/[^/]+\.(md|markdown)$/;
// The README basename rule below is the only path by which a skills/docs file
// could be classified prose, so carve the normative-contract subtree out here
// so a README-named contract never arms deslop.
const SKILLS_DOCS_EXEMPT_RE = /^(skills\/docs|\x2eclaude\/skills\/docs)\//;

/**
 * Whether a file path is on the prose surface. skills/docs/** (and
 * .claude/skills/docs/**) is exempt across all rules, including the README
 * basename rule.
 */
export function isProsePath(filePath: unknown) {
  // Exported trust-boundary guard: fail closed (false) on a non-string/empty
  // argument rather than crashing.
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  // The exact git name: a backslash is part of it, so it cannot move a file into an exempt tree.
  const fp = filePath;
  if (SKILLS_DOCS_EXEMPT_RE.test(fp)) return false;
  if (PROSE_PATH_RE.test(fp)) return true;
  if (NARRATIVE_DOC_RE.test(fp)) return true;
  const base = fp.split("/").pop() ?? "";
  if (base.startsWith("README")) return true;
  return false;
}

export interface T0Result {
  /** Flat file paths. */
  files: string[];
  /** True when all entries are renames (no adds/deletes/modifies). */
  renameOnly: boolean;
  /** True when all files are under docs/ or have a docs extension (.md/.markdown). */
  allDocs: boolean;
  /** True when a content-carrying row is on the prose surface. */
  prosePresent: boolean;
}

/**
 * Parse `git diff --name-status` output into a T0 analysis. Line format:
 * `<status>\t<path>` or `<status>\t<old>\t<new>`.
 */

/** Normalize path separators to forward slashes (Windows backslash paths). */
function normalizeSep(filePath: string) {
  return filePath.replaceAll("\\", "/");
}

// ---------------------------------------------------------------------------
// Git path text: the decoder that the readers of the gate diff use
// ---------------------------------------------------------------------------

const C_ESCAPES: Record<string, number> = {a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Decode a path token from git output. Git quotes a path (`"..."`) that holds a
 * `"`, a `\`, a control character or, under `core.quotePath`, a non-ASCII byte,
 * and C-escapes the content. Whitespace is part of a name: only the one TAB that
 * git appends to a `---`/`+++` path is removed.
 */
export function decodeGitDiffPathToken(raw: unknown): string {
  const token = typeof raw === "string" ? raw.replace(/\t$/, "") : "";
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) return token;
  const parts: Buffer[] = [];
  for (const [text, octal, escape] of token.slice(1, -1).matchAll(/\\([0-7]{3})|\\([abtnvfr"\\])|[^\\]+|\\/g)) {
    if (octal) parts.push(Buffer.from([parseInt(octal, 8)]));
    else if (escape) parts.push(Buffer.from([C_ESCAPES[escape]]));
    else parts.push(Buffer.from(text, "utf8"));
  }
  return Buffer.concat(parts).toString("utf8");
}

/** A `diff --git`/`---`/`+++` token without its one-letter prefix (`a/`, `b/`, mnemonic). */
const headerTokenPath = (token: string) => decodeGitDiffPathToken(token).replace(/^[abciow]\//, "");

/**
 * The old and new path of one diff file block, read from its header lines (before
 * the first `@@`). `rename`/`copy` lines and `---`/`+++` override the
 * `diff --git` line, which is ambiguous for unquoted paths with spaces.
 * `blockLines` starts with the `diff --git ` line.
 */
export function diffBlockPaths(blockLines: string[]): { oldPath: string | null; newPath: string | null } {
  const header = blockLines[0] ?? "";
  // The `s` flag: an unquoted U+2028 in a name is no line end to git.
  const same = /^diff --git a\/(.*) b\/\1$/s.exec(header);
  const tokens = same
    ? [`a/${same[1]}`, `b/${same[1]}`]
    : (/^diff --git ("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/s.exec(header)?? /^diff --git (a\/.*) (b\/.*)$/s.exec(header))?.slice(1);
  let [oldPath, newPath] = tokens ? tokens.map(headerTokenPath) : [null, null];
  for (const line of blockLines.slice(1)) {
    if (line.startsWith("@@")) break;
    const moved = /^(?:rename|copy) (from|to) (.+)$/s.exec(line);
    if (moved?.[1] === "from") oldPath = decodeGitDiffPathToken(moved[2]);
    else if (moved) newPath = decodeGitDiffPathToken(moved[2]);
    else if (line.startsWith("--- ") && line.slice(4).trim() !== "/dev/null") oldPath = headerTokenPath(line.slice(4));
    else if (line.startsWith("+++ ") && line.slice(4).trim() !== "/dev/null") newPath = headerTokenPath(line.slice(4));
  }
  return { oldPath, newPath };
}

/**
 * Split a unified diff into per-file blocks: `{ path, hunks }`, where `hunks`
 * is each `@@ ... @@` section's raw text (header line + body), verbatim. A file
 * with no `@@` section (binary diff, pure rename) yields `hunks: []`.
 * @param {string} diffOutput
 * @returns {Array<{ path: string|null, hunks: string[] }>}
 */
export function parseDiffFileBlocks(diffOutput: unknown) {
  if (typeof diffOutput !== "string" || diffOutput.length === 0) return [];
  const lines = diffOutput.split("\n");
  const blocks: { path: string | null; hunks: string[] }[] = [];
  let current = null as { headerLines: string[]; hunks: string[] } | null;
  let currentHunkLines = null as string[] | null;
  const closeHunk = () => {
    if (current && currentHunkLines) {
      current.hunks.push(currentHunkLines.join("\n"));
      currentHunkLines = null;
    }
  };
  const closeBlock = () => {
    closeHunk();
    if (current) {
      const { oldPath, newPath } = diffBlockPaths(current.headerLines);
      blocks.push({ path: newPath ?? oldPath, hunks: current.hunks });
    }
    current = null;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      closeBlock();
      current = { headerLines: [line], hunks: [] };
      continue;
    }
    if (!current) continue; // no leading preamble is expected in a `git diff` output
    if (line.startsWith("@@")) {
      closeHunk();
      currentHunkLines = [line];
      continue;
    }
    if (currentHunkLines) {
      currentHunkLines.push(line);
      continue;
    }
    current.headerLines.push(line);
  }
  closeBlock();
  return blocks;
}

// ---------------------------------------------------------------------------
// Glob-style path-pattern matching (shared by gates.size tier patterns and
// `classify.paths`). A minimal shell-glob subset: "**/" matches zero-or-more
// whole path segments, a lone "**" matches any suffix including "/", a single
// "*" matches within one path segment, everything else is literal. The pattern
// is separator-normalized; the candidate is an exact git name, so a backslash in
// it is a name character. Matching is anchored to the whole path and
// case-sensitive. Compiled patterns are cached.
// ---------------------------------------------------------------------------

function escapeGlobLiteral(ch: string) {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

const globPatternCache = new Map<string, RegExp>();

function globToRegExp(pattern: string) {
  const normalizedPattern = normalizeSep(pattern);
  const cached = globPatternCache.get(normalizedPattern);
  if (cached) return cached;
  let re = "";
  for (let i = 0; i < normalizedPattern.length; i += 1) {
    const ch = normalizedPattern[i];
    if (ch === "*" && normalizedPattern[i + 1] === "*") {
      if (normalizedPattern[i + 2] === "/") {
        re += "(?:.*/)?"; // "**/" — zero or more whole path segments
        i += 2;
      } else {
        re += ".*"; // lone "**" — any suffix, including "/"
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*"; // single "*" — within one path segment only
    } else {
      re += escapeGlobLiteral(ch);
    }
  }
  const compiled = new RegExp(`^${re}$`, "s"); // a line break is part of a name
  globPatternCache.set(normalizedPattern, compiled);
  return compiled;
}

export function matchesGlob(filePath: unknown, pattern: unknown) {
  if (typeof filePath !== "string" || typeof pattern !== "string" || pattern.length === 0) return false;
  return globToRegExp(pattern).test(filePath);
}

// ---------------------------------------------------------------------------
// Repository classification rules (the `.devloops` `classify` key)
// ---------------------------------------------------------------------------

// Dev-loop config sources: reviewer pool/prompts and shipped defaults. A change
// there rewrites the review system itself, so no repository rule may
// reclassify them.
const DEV_LOOP_CONFIG_SOURCE_RE = /(^|\/)(\.devloops(\.(ya?ml|json))?|\.pi\/dev-loop\/(settings|defaults)(\.[^/]+)?|packages\/core\/src\/config\/extension-defaults\.yaml)$/;

/**
 * Whether a path is a dev-loop config source. Separators are normalized so
 * Windows paths match.
 */
export function isDevLoopConfigSourcePath(filePath: unknown) {
  if (typeof filePath !== "string") return false;
  return DEV_LOOP_CONFIG_SOURCE_RE.test(filePath.trim().replace(/\\/g, "/"));
}

interface PathRule {
  pattern: string;
  kind: string;
}

export interface ClassifyRules {
  /** Lowercase `.ext` to kind. */
  extensions: ReadonlyMap<string, string>;
  /** In listed order. */
  paths: ReadonlyArray<PathRule>;
}

/**
 * Compile validated `classify` config into a rule set for {@link classifyFile}.
 * Pure. Returns null when the config carries no rules.
 */
export function compileClassifyRules(classifyConfig: { extensions?: Record<string, string[] | undefined>; paths?: PathRule[] } | null | undefined): ClassifyRules | null {
  if (!classifyConfig || typeof classifyConfig !== "object") return null;
  const extensions = new Map<string, string>();
  for (const [kind, list] of Object.entries(classifyConfig.extensions ?? {})) {
    for (const ext of list ?? []) extensions.set(String(ext).toLowerCase(), kind);
  }
  const paths = (classifyConfig.paths ?? []).map(({ pattern, kind }) => ({ pattern, kind }));
  if (extensions.size === 0 && paths.length === 0) return null;
  return Object.freeze({ extensions, paths: Object.freeze(paths) });
}

export function analyzeT0(nameStatusOutput: string, rules?: ClassifyRules | null): T0Result {
  // No trim of the output: the last row's name can end in whitespace.
  const lines = nameStatusOutput.split("\n").map((line) => line.replace(/\r$/, "")).filter(Boolean);
  const files: string[] = [];
  let renameCount = 0;
  // Prose arming is scoped to content-carrying rows: a pure deletion (`D`) has
  // no prose content to strip, so it must not arm deslop. Added/modified/
  // renamed-dest rows carry content and arm prose.
  let prosePresent = false;

  for (const line of lines) {
    if (!line.includes("\t")) continue; // malformed name-status line: no path to read
    const parts = line.split("\t");
    const status = parts[0];
    const rawPath = parts.length >= 3 ? parts[2] : parts[1];
    // A quoted token is git's literal name, so a backslash in it is no separator.
    const path = rawPath.startsWith('"') ? decodeGitDiffPathToken(rawPath) : normalizeSep(rawPath);
    if (!path) continue;

    files.push(path);

    if (status.startsWith("R")) renameCount++;
    // Pure deletions (`D`) and a pure `R100` rename (100% similarity, no content
    // changed) are content-free and must not arm deslop. Renames scored below
    // 100 carry content and still arm prose.
    if (prosePresent) continue;
    if (status === "D" || status.startsWith("D")) continue;
    if (status.startsWith("R") && status === "R100") continue;
    if (isProsePath(path)) prosePresent = true;
  }

  const renameOnly = files.length > 0 && renameCount === files.length;
  // Derive from the shared classifier so this predicate can't drift: a code/
  // config/test file under docs/ is not docs, so a mixed diff including one is
  // not docs-only.
  const allDocs = files.length > 0 && files.every((f) => classifyFile(f, rules) === "docs");

  return {
    files,
    renameOnly,
    allDocs,
    prosePresent,
  };
}

/**
 * Classify a single file path into a high-level category: "code", "docs",
 * "config", "test", "ci", "asset" or "unknown".
 *
 * `rules` are the repository rules: first matching `paths` entry, then
 * `extensions`, then the built-in tables. `.github/` paths and dev-loop config
 * sources ignore the rules. A backslash is part of the name.
 */
export function classifyFile(filePath: string, rules?: ClassifyRules | null): string {
  // Whitespace at the end of a name does not change its file kind.
  const fp = filePath.trimEnd();
  const base = fp.split("/").pop()!; // `!`: `split` returns at least one entry
  // Extension excludes a leading-dot dotfile (`.nvmrc` → "", not ".nvmrc"), so
  // runtime-version dotfiles never match an extension table and fall through to
  // "unknown".
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";

  if (fp.startsWith(".github/")) {
    return "ci";
  }
  if (rules) {
    // Not isDevLoopConfigSourcePath: it splits on a backslash, and "config" is weaker than "unknown".
    if (DEV_LOOP_CONFIG_SOURCE_RE.test(fp.trim())) return "config";
    for (const rule of rules.paths) {
      if (matchesGlob(fp, rule.pattern)) return rule.kind;
    }
    const ruleKind = rules.extensions.get(ext);
    if (ruleKind) return ruleKind;
  }
  // Config wins over every later surface: a manifest/data file (even one hosted
  // under docs/, or a build.gradle.kts that also has a code extension) is config,
  // not prose or code. `.ruby-version`/`.nvmrc` are absent from all tables and so
  // stay "unknown" — a runtime bump must re-run ci-guard/determinism, not carry a
  // stale clean verdict.
  if (
    CONFIG_EXTENSIONS.has(ext) ||
    CONFIG_BASENAMES.has(base) ||
    DOTFILE_CONFIG_BASENAMES.has(base) ||
    base.startsWith("build.gradle")
  ) {
    return "config";
  }
  // Assets win over the test conventions: `test/fixtures/logo.png` is an asset.
  if (!fp.startsWith("docs/") && ASSET_EXTENSIONS.has(ext)) {
    return "asset";
  }
  // Generic test convention, part 1: a basename carrying a test/spec token
  // (`*_test.*`, `*_spec.*`, `test_*`, `*.test.*`, `*.spec.*`) is a test wherever
  // it lives — a strong per-file signal that subsumes the old `.test.` and Ruby
  // `*_spec.rb`/`*_test.rb` rules and wins even under `docs/`.
  if (TEST_BASENAME_RE.test(base)) {
    return "test";
  }
  // Generic test convention, part 2: a `test`/`tests`/`spec`/`specs`/`__tests__`
  // path segment at any depth. Subsumes the old root-anchored `test/`/`spec/`
  // rules and broadens them to nested suites (`packages/core/test/foo.mjs`).
  // Excluded under `docs/`: the old rule anchored test dirs at the ROOT, so a
  // docs-tree prose file (`docs/specs/queue-mode/SPEC.md`) was never a test — the
  // widened any-depth scan must not reclassify it. This only skips the
  // DIRECTORY-based classification; a code/config file or a test-token basename
  // under docs/ is still classified by the extension/basename rules above and
  // below (`docs/example.mjs` → code, `docs/x.test.mjs` → test).
  const dirs = fp.split("/").slice(0, -1);
  if (!fp.startsWith("docs/") && dirs.some((seg) => TEST_DIR_SEGMENTS.has(seg))) {
    return "test";
  }
  // Broad source table: a file in any covered language is code, not prose, even
  // under docs/. Web source and assets apply outside docs/ only.
  const underDocs = fp.startsWith("docs/");
  if (CODE_EXTENSIONS.has(ext) || CODE_BASENAMES.has(base) || (!underDocs && WEB_CODE_EXTENSIONS.has(ext))) {
    return "code";
  }
  if (fp.startsWith("docs/") || DOCS_EXTENSIONS.has(ext) || DOCS_BASENAME_RE.test(base)) {
    return "docs";
  }
  return "unknown";
}
// ---------------------------------------------------------------------------
// T1: Hunk-level analysis
// ---------------------------------------------------------------------------

export interface T1Result {
  /** Detected change categories. */
  changeCategories: string[];
  hunkCount: number;
  lineStats: { added: number; deleted: number };
}

/** Whether a diff line's content (prefix stripped) is a comment or blank line. */
function isNonLogicLine(content: string) {
  if (content === "") return true;
  if (content.startsWith("//") || content.startsWith("/*") || content.startsWith("*")) return true;
  // import/export/require lines are NOT non-logic — they change dependencies
  // and should not be classified as COMMENT_ONLY
  return false;
}

// Security-sensitive seams: touching these primitives on caller-/plan-
// influenced input is where trust-boundary bugs concentrate. A changed line
// matching any triggers the SECURITY_SENSITIVE_SEAM category, adding an up-front
// adversarial threat-model angle. Fail-safe: over-selection just adds one lens.
// Plain readFile/writeFile are excluded (ubiquitous JSON I/O would flag nearly
// every diff); the browser/process/network/destructive-fs/upload seams below
// cover the genuinely dangerous surface.
const SECURITY_SEAM_PATTERNS = [
  // Browser automation (driving a real browser over semi-trusted navigation)
  /\b(playwright|webkit|chromium|puppeteer)\b/i,
  /\bpage\.(goto|click|fill|evaluate|type|press|selectOption|setInputFiles|route|addInitScript)\b/,
  /\.newPage\s*\(/,
  /\bbrowser\.newContext\b/,
  // Child-process / shell execution
  /\bchild_process\b/,
  /\b(exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(/,
  /\bshell\s*:\s*true\b/,
  // Untrusted network fetch
  /\bfetch\s*\(/,
  /\bhttps?\.(get|request)\s*\(/,
  /\b(axios|node-fetch|undici)\b/,
  // Destructive filesystem ops + local-file upload (caller-path removal/read)
  /\b(rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\s*\(/,
  /\bsetInputFiles\s*\(/,
];

/** Whether a changed diff line (prefix stripped) touches a security-sensitive seam. */
function isSecuritySensitiveSeamLine(content: string) {
  return SECURITY_SEAM_PATTERNS.some((re) => re.test(content));
}

/**
 * Scan a unified diff for a security-sensitive seam on any added/removed LOGIC
 * line of a CODE file. Two gates keep it precise: (1) only files classifyFile()
 * calls `code` are scanned, so a yaml/json/md line naming a primitive never
 * triggers; (2) !isNonLogicLine, so a comment naming a primitive never triggers.
 * Runs independently of the T0/T1 path so it also covers a pure-code diff, the
 * most concentrated seam case.
 */
export function diffHasSecuritySeam(diffOutput: string | null | undefined, rules?: ClassifyRules | null) {
  if (!diffOutput) return false;
  let inHunk = false;
  // Only CODE files can carry an executable seam: a YAML/markdown/JSON line
  // naming a primitive (e.g. `shell: true`) is not a seam. Track the current
  // file from the `--- a/`/`+++ b/` headers and gate on classifyFile === "code".
  // Bare-hunk input (no header, used in tests) defaults to code so it still scans.
  let currentFileIsCode = true;
  let fromPath = null;
  for (const line of diffOutput.split("\n")) {
    // A file's header block ends the previous hunk run; inside a hunk every
    // "---"/"+++" line is content (a removed "-- x" renders as "--- x").
    if (line.startsWith("diff --git ")) { inHunk = false; continue; }
    if (!inHunk && line.startsWith("--- ")) {
      const p = decodeGitDiffPathToken(line.slice(4)).replace(/^a\//, "");
      fromPath = p === "/dev/null" ? null : p;
      continue;
    }
    if (!inHunk && line.startsWith("+++ ")) {
      const p = decodeGitDiffPathToken(line.slice(4)).replace(/^b\//, "");
      const effective = p === "/dev/null" ? fromPath : p;
      currentFileIsCode = effective != null && classifyFile(effective, rules) === "code";
      continue;
    }
    if (line.startsWith("@@")) { inHunk = true; continue; }
    if (!inHunk || !currentFileIsCode) continue;
    if (!line.startsWith("+") && !line.startsWith("-")) continue;
    const content = line.slice(1).trim();
    if (isNonLogicLine(content)) continue;
    if (isSecuritySensitiveSeamLine(content)) return true;
  }
  return false;
}

/**
 * Analyze unified diff hunks to classify change types.
 *
 * Detects:
 * - COMMENT_ONLY: only comment lines changed
 * - DOCS_ONLY: emitted when docs files are present (presence-based, not exclusive)
 * - CONFIG_ONLY: only config files changed
 * - TEST_ONLY: only test files changed
 * - RENAME_ONLY: all renames, no content changes
 * - LOGIC_CHANGE: any non-trivial code change
 *
 * `diffOutput` is raw unified diff output; `t0` is the T0 result for context.
 */
export function analyzeT1(diffOutput: string, t0: T0Result, rules?: ClassifyRules | null): T1Result {
  const lines = diffOutput.split("\n");
  let hunkCount = 0;
  let added = 0;
  let deleted = 0;
  const categories = new Set<string>();

  let inHunk = false;
  let hasLogicChange = false;
  let hasAnyChangedLine = false;

  for (const line of lines) {
    // A new file's header block ends the previous file's hunk run. Resetting
    // here lets the counting below treat EVERY +/- line inside a hunk as
    // content: a removed line whose content starts with "--" (a CLI flag, a YAML
    // separator) renders as "---…" and a prefix-based header exclusion would
    // silently drop it from the counts.
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    // Track hunk headers
    if (line.startsWith("@@")) {
      hunkCount++;
      inHunk = true;
      continue;
    }

    if (!inHunk) continue;

    // Track line stats and classify
    const isAdd = line.startsWith("+");
    if (!isAdd && !line.startsWith("-")) continue;
    if (isAdd) added++; else deleted++;
    hasAnyChangedLine = true;
    if (!isNonLogicLine(line.slice(1).trim())) hasLogicChange = true;
  }

  // Build categories from T0 (shared with inferCategoriesFromT0) + hunk analysis.
  for (const c of t0FileCategories(t0, rules)) categories.add(c);
  if (hasLogicChange) categories.add("LOGIC_CHANGE");
  // a diff touching a security-sensitive seam gets an up-front adversarial
  // threat-model angle, batched at draft time instead of drip-fed via Copilot.
  if (diffHasSecuritySeam(diffOutput, rules)) categories.add("SECURITY_SENSITIVE_SEAM");
  // Mixed diffs never satisfy the exclusive `_ONLY` checks (some files are code),
  // so union each peripheral surface by PRESENCE (e.g. code+workflow pulls
  // ci-guard alongside LOGIC_CHANGE). The single-surface path keeps exclusive
  // semantics.
  for (const c of t0PresentSurfaceCategories(t0, rules)) categories.add(c);

  // COMMENT_ONLY: real diff, all changed lines non-logic, not a rename.
  if (hunkCount > 0 && hasAnyChangedLine && !hasLogicChange && !t0.renameOnly) {
    categories.add("COMMENT_ONLY");
  }

  return {
    changeCategories: [...categories],
    hunkCount,
    lineStats: { added, deleted },
  };
}

// ---------------------------------------------------------------------------
// Combined analysis
// ---------------------------------------------------------------------------

export interface DiffAnalysis {
  t0: T0Result;
  t1: T1Result;
  /** True when heuristics cannot confidently classify. */
  ambiguous: boolean;
  /** True when a mixed diff needed hunk-level analysis but the full-diff capture was absent/empty (see analyzeDiff). */
  fullDiffMissing: boolean;
}

/**
 * Categories derivable from T0 file classification alone (no hunk content).
 * Shared by analyzeT1 (which adds hunk-derived LOGIC_CHANGE/COMMENT_ONLY on top)
 * and inferCategoriesFromT0 (the no-T1 path). All checks are length-guarded so an
 * empty file list yields no category.
 */
function t0FileCategories(t0: T0Result, rules?: ClassifyRules | null): string[] {
  if (t0.files.length === 0) return [];
  const categories: string[] = [];
  if (t0.renameOnly) categories.push("RENAME_ONLY");
  if (t0.allDocs) categories.push("DOCS_ONLY");
  if (t0.prosePresent) categories.push("PROSE_PRESENT");
  if (t0.files.every((f) => classifyFile(f, rules) === "config")) categories.push("CONFIG_ONLY");
  if (t0.files.every((f) => classifyFile(f, rules) === "test")) categories.push("TEST_ONLY");
  if (t0.files.every((f) => classifyFile(f, rules) === "ci")) categories.push("CI_ONLY");
  return categories;
}

/**
 * Surface categories present in a MIXED diff (>=1 file of the surface), used by
 * the hunk-level path to union a mixed diff's peripheral lenses on top of
 * LOGIC_CHANGE. Presence (not exclusivity) is the correct trigger for a mixed
 * diff. Renames are handled by the exclusive path, so excluded here.
 */
function t0PresentSurfaceCategories(t0: T0Result, rules?: ClassifyRules | null) {
  const categories: string[] = [];
  const cats = new Set(t0.files.map((f) => classifyFile(f, rules)));
  if (cats.has("docs")) categories.push("DOCS_ONLY");
  if (t0.prosePresent) categories.push("PROSE_PRESENT");
  if (cats.has("config")) categories.push("CONFIG_ONLY");
  if (cats.has("test")) categories.push("TEST_ONLY");
  if (cats.has("ci")) categories.push("CI_ONLY");
  return categories;
}

/**
 * Infer change categories from T0 analysis when T1 (hunk-level) is not run.
 * Reuses the shared T0 file-category derivation, then adds the pure-code
 * LOGIC_CHANGE inference that the hunk-level path would otherwise supply.
 */
function inferCategoriesFromT0(t0: T0Result, rules?: ClassifyRules | null) {
  const categories = t0FileCategories(t0, rules);
  // Pure code-only change (all files classify as code, not a rename) is a
  // LOGIC_CHANGE. Without this an all-code diff yields no category and loses
  // the justified code-review core from best-effort selection.
  if (!t0.renameOnly && t0.files.length > 0 && t0.files.every((f) => classifyFile(f, rules) === "code")) {
    categories.push("LOGIC_CHANGE");
  }
  return categories;
}

/**
 * Run full diff analysis (T0 + T1 if needed).
 *
 * T0 always runs. T1 runs when T0 doesn't produce a clear single-category result.
 * When T1 is not run (unambiguous diff), categories are inferred from T0 so
 * dynamic angle resolution can still narrow the angle list.
 */
export function analyzeDiff({ nameStatusOutput, diffOutput, rules }: { nameStatusOutput: string; diffOutput?: string; rules?: ClassifyRules | null }): DiffAnalysis {
  const t0 = analyzeT0(nameStatusOutput, rules);
  let t1: T1Result | null = null;

  // T0 is unambiguous when: renameOnly, allDocs, or single clear category
  const t0Ambiguous = !t0.renameOnly && !t0.allDocs && t0.files.length > 1 &&
    new Set(t0.files.map((f) => classifyFile(f, rules))).size > 1;

  // A full-diff capture is usable evidence only when it carries non-whitespace
  // content. A whitespace-only capture (e.g. "   \n") must take the SAME
  // fail-closed path as an absent/empty one: T1 must not run and
  // `fullDiffMissing` must fire, so a gate needing the full diff cannot read a
  // hunk-less whitespace capture as complete evidence.
  const hasDiffText = typeof diffOutput === "string" && diffOutput.trim().length > 0;

  if (t0Ambiguous && hasDiffText) {
    t1 = analyzeT1(diffOutput, t0, rules);
  }

  // When t1 is null (unambiguous diff), infer categories from t0
  // so dynamic angle resolution can narrow for config-only / test-only etc.
  if (!t1) {
    // A genuinely MIXED diff whose T1 never ran (no diffOutput) still has
    // honest T0 surface evidence. Reuse the same surface-presence categories
    // as the hunk path, and add LOGIC_CHANGE when code is present, so
    // best-effort selection retains the code-review core without widening to
    // the full pool.
    const changeCategories = t0Ambiguous
      ? [
          ...t0PresentSurfaceCategories(t0, rules),
          ...(t0.files.some((f) => classifyFile(f, rules) === "code") ? ["LOGIC_CHANGE"] : []),
        ]
      : inferCategoriesFromT0(t0, rules);
    t1 = {
      changeCategories,
      hunkCount: 0,
      lineStats: { added: 0, deleted: 0 },
    };
  }

  // Seam detection runs on the raw diff regardless of the T0/T1 path, so a
  // pure-code diff (T1 skipped) editing a browser/exec/fetch/fs-mutation driver
  // still triggers the threat-model angle.
  if (!t1.changeCategories.includes("SECURITY_SENSITIVE_SEAM") && diffHasSecuritySeam(diffOutput, rules)) {
    t1.changeCategories.push("SECURITY_SENSITIVE_SEAM");
  }

  // `ambiguous` flags one case: a diff T0 could not classify (mixed categories)
  // AND its available analysis produced no category. Empty categories resolve
  // through mandatory-floor best-effort selection, while a hunk-less mixed diff
  // with T0 surface evidence stays classified and keeps its justified core.
  const ambiguous = t0Ambiguous && t1.changeCategories.length === 0;

  // Evidence-availability signal, SEPARATE from `ambiguous` on purpose. A mixed
  // diff whose hunk-level analysis never ran (no full-diff capture) legitimately
  // classifies through its honest T0 surfaces for ANGLE SELECTION — that is what
  // keeps the code-review core in the best-effort subset without widening to the
  // whole pool. But a fail-closed gate that needs the FULL diff (the size
  // budget's unwaivable block) must not read that angle-selection fallback as
  // complete evidence: `ambiguous` is now false for this case, so such a gate
  // would silently downgrade. Consumers that need the diff itself key off THIS
  // flag instead of piggybacking on the angle classifier's ambiguity flag.
  const fullDiffMissing = t0Ambiguous && !hasDiffText;

  return { t0, t1, ambiguous, fullDiffMissing };
}
