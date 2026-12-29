/** Reading of rule markers, rule references and rule IDs in the contract text. */
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]$/u, "");

const SOURCE_ROOTS = ["skills", "agents", "commands", "docs"];
const MARKER_RE = /<!--\s*rule:\s*([A-Z][A-Z0-9-]*)\s*-->/g;
const REF_RE = /<!--\s*rule-ref:\s*([A-Z][A-Z0-9-]*)\s*-->|\[([A-Z0-9]+(?:-[A-Z0-9]+){2,})\]\([^)]*\)/g;
// Registry-ID shape used to spot enforcement citations in runtime source.
// First segment is 3+ uppercase chars so 3-letter prefixes (OPS-, ADR-) are
// detectable, consistent with the canonical MARKER_RE grammar above.
export const RULE_ID_SHAPE_RE = /\b[A-Z][A-Z0-9]{2,}(?:-[A-Z0-9]{2,})+\b/g;
// Registry-compatible citation matcher: later segments may be one character
// (`LOCAL-PHASE-ONE-AT-A-TIME`). Callers filter matches through the registry.
export const RULE_ID_CITATION_RE = /\b[A-Z][A-Z0-9]{2,}(?:-[A-Z0-9]+)+\b/g;

// Cited rule IDs whose definition lands in a later, drain-ordered change. A
// listed ID may be cited before it is defined (no unresolved_rule_reference or
// phantom_rule_citation); once it is defined the entry is stale and gates
// (resolved_forward_reference_entry) until removed. Every other undefined
// cited ID still fails.
export const FORWARD_RULE_REFERENCES: ReadonlySet<string> = Object.freeze(new Set<string>());

// Registry-ID-shaped tokens that appear in runtime source but are ordinary
// English/technical/placeholder tokens, not rule citations. Mirrors the
// KNOWN_INTENTIONAL_DUPLICATE_SENTENCES allowlist pattern: without this, a raw
// shape scan would flag FAIL-CLOSED / BEST-EFFORT / PROJ-123 as phantom rule
// citations. A NEW unknown token in runtime source that is not a real registry
// ID and not on this list is treated as a phantom citation (gating).
export const NON_RULE_TOKENS = new Set([
  "ACCEPT-CRITERIA-VERIFY-AND",
  "AGENT-LEVEL",
  "AXIS-TEXT-DELIMITER",
  "BEST-EFFORT",
  "CLEANUP-SAFETY",
  "DEFAULT-SAFE",
  "FAIL-CLOSED",
  "FAIL-OPEN",
  "FAIL-SOFT",
  "FALSE-ACCEPTS",
  "GATE-AUTHORED",
  "HEAD-ADVANCED",
  "INLINE-INTERPRETER",
  "INTERNALLY-CONSISTENT",
  "LOCAL-FIRST",
  "LOCATABLE-SHAPED",
  "MANY-TO-ONE",
  "MARKER-ONLY",
  "MUST-RE-RUN",
  "NON-FATAL",
  "OWN-AUTHORED",
  "PATH-NUMBERING",
  "POST-CAP",
  "PREFIX-ONLY",
  "PROJ-123",
  "PURE-DETERMINISTIC",
  "SHA-256",
  "SUPERSEDE-NOT-REWRITE",
  "TOP-LEVEL",
  "VERDICT-ONLY",
  "WORK-DEDUP",
  "YYYY-MM-DD",
  "YYYY-MM-DDTHH",
]);

export interface RuleDefinition {
  id: string;
  file: string;
  line: number;
  body: string;
}

// A registry entry is unchecked JSON; every field is checked below.
export function normalizeRuleEntry(entry: any) {
  if (typeof entry === "string") return { id: entry, enforcement: "runtime" };
  if (entry === null || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || entry.id.trim() === "") {
    return {
      id: undefined,
      enforcement: "runtime",
      invalid: true,
      reason: entry === null ? "null entry" : Array.isArray(entry) ? `array entry` : typeof entry.id !== "string" ? `expected a string "id", got ${typeof entry.id}` : `empty "id"`,
    };
  }
  return {
    id: entry.id as string,
    enforcement: (entry.enforcement || "runtime") as string,
    enforcementNote: entry.enforcementNote as unknown,
  };
}

async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "tmp" || entry.name === "site" || entry.name === ".claude") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && entry.name.endsWith(".md")) yield full;
  }
}

export async function collectContractMarkdownFiles(repoRoot: string = REPO_ROOT) {
  const files: string[] = [];
  for (const root of SOURCE_ROOTS) {
    for await (const file of walk(path.join(repoRoot, root))) {
      files.push(file);
    }
  }
  return files.sort();
}

/**
 * Rule ID to `{ doc, text }` for the first `<!-- rule: ID -->` marker in the sorted contract files; `doc` is the
 * repo-relative path. A file that disappears during the scan is skipped.
 */
export async function ruleOwnerIndex(repoRoot: string = REPO_ROOT) {
  const owners = new Map<string, { doc: string; text: string }>();
  for (const file of await collectContractMarkdownFiles(repoRoot)) {
    const doc = path.relative(repoRoot, file).split(path.sep).join("/");
    const content = await readFile(file, "utf8").catch((error) => {
      if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error?.code)) return null;
      throw error;
    });
    if (content == null) continue;
    for (const def of extractRuleDefinitions(content, doc)) if (!owners.has(def.id)) owners.set(def.id, { doc, text: def.body });
  }
  return owners;
}

export function lineFor(content: string, index: number) {
  return content.slice(0, index).split(/\r?\n/).length;
}

export function stripFences(content: string) {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fence = "";
  return lines.map((line) => {
    const m = line.trim().match(/^(```|~~~)/);
    if (m) {
      if (!inFence) {
        inFence = true;
        fence = m[1]!;
      } else if (line.trim().startsWith(fence)) {
        inFence = false;
        fence = "";
      }
      return "";
    }
    return inFence ? "" : line;
  }).join("\n");
}

function extractRuleBody(content: string, markerIndex: number) {
  const after = content.slice(markerIndex).replace(MARKER_RE, "").replace(/<!--[\s\S]*?-->/g, "").trimStart();
  const firstLine = (after.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#") && !line.startsWith("<!--")) ?? "");
  return firstLine.replace(/^`[A-Z][A-Z0-9-]*`\s*\|\s*/, "").replace(/\s*\|\s*$/, "").replace(/\s+/g, " ").trim();
}

export function extractRuleDefinitions(content: string, file: string): RuleDefinition[] {
  const defs: RuleDefinition[] = [];
  const scan = stripFences(content);
  for (const match of scan.matchAll(MARKER_RE)) {
    defs.push({ id: match[1]!, file, line: lineFor(scan, match.index), body: extractRuleBody(scan, match.index) });
  }
  return defs;
}

export function extractRuleReferences(content: string, file: string) {
  const refs: { id: string; file: string; line: number }[] = [];
  const scan = stripFences(content);
  for (const match of scan.matchAll(REF_RE)) {
    const id = (match[1] || match[2])!;
    refs.push({ id, file, line: lineFor(scan, match.index) });
  }
  return refs;
}

// Shared rule-body normalization: drop code spans, modal verbs and punctuation,
// so a reworded-modality or re-punctuated copy still compares equal.
export function normalizeRuleBody(text: string) {
  return text.toLowerCase().replace(/`[^`]+`/g, "").replace(/\b(must|shall|should|may|not)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}
export const MIN_NORMALIZED_BODY_LENGTH = 24;

/**
 * Rule bodies defined in `sources` ([{ file, content }], read through
 * extractRuleDefinitions) that appear copied into `text`, compared under the
 * detectNearDuplicates normalization. A text that cites a rule by ID only
 * yields no match. Returns the embedded definitions ({ id, file, line, body }).
 */
export function findEmbeddedRuleBodies(text: unknown, sources: readonly { file: string; content: string }[]) {
  // ponytail: compares only the first-line rule body as an exact normalized
  // substring; bodies under MIN_NORMALIZED_BODY_LENGTH and paraphrases go
  // undetected. Upgrade path: sentence-level shingles.
  const haystack = ` ${normalizeRuleBody(String(text ?? ""))} `;
  const embedded: RuleDefinition[] = [];
  for (const { file, content } of sources) {
    for (const def of extractRuleDefinitions(content, file)) {
      const needle = normalizeRuleBody(def.body);
      if (needle.length >= MIN_NORMALIZED_BODY_LENGTH && haystack.includes(` ${needle} `)) embedded.push(def);
    }
  }
  return embedded;
}
