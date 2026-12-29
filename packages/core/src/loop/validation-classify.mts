import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse as parseYaml } from "yaml";
import { matchesGlob } from "../analysis/diff-analyzer.mts";
import { ValidationConfig } from "../config/config.mts";
import { DEVLOOPS_CONFIG_VARIANTS, verificationCommandSegments } from "./bash-command-classify.mjs";
import { gitEnvNoDirOverrides } from "./git-env.mts";

const COMPONENT_SUITES = new Set(["test:core", "test:scripts", "test:assets", "test:extension", "test:dev-loop", "test:pack", "test:docs", "test:workflows"]);
const FULL_SUITES = ["test:all", "test:docs", "test:workflows"];
const EXACT_TEST_FILE = /^(?:run\s+)?[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?(?:\s|$)/;

/** Classify a shell command's validation reach, including compound commands. */
export function classifyValidationCommand(command: string) {
  if (/(?:^|[;&|\n])\s*\.\/scripts\/verify\.m[jt]s(?:\s|$)/.test(command)) return "full-repository";
  const suites = new Set();
  let targeted = false;
  for (const segment of verificationCommandSegments(command)) {
    const scriptPath = segment.match(/^(?:(?:bun|node)\s+)?((?:\.\/)?scripts\/[\w./-]+\.m[jt]s)(?:\s|$)/)?.[1];
    if (scriptPath && /^scripts\/verify\.m[jt]s$/.test(posix.normalize(scriptPath))) return "full-repository";
    const bunTest = segment.match(/^bun\s+test(?:\s+(.*))?$/i);
    if (bunTest) {
      if (!EXACT_TEST_FILE.test(bunTest[1] ?? "")) return "full-repository";
      targeted = true;
      continue;
    }
    const packageRun = segment.match(/^(?:bun|npm|pnpm|yarn)(?:\s+(?:(?:--prefix|--dir|--cwd)\s+\S+|--\S+))*\s+(?:run\s+)?(test(?::[\w-]+)*|verify(?::[\w-]+)*|build(?::[\w-]+)*|assets:check|schema:check)(?:\s|$)/i);
    if (packageRun) {
      const name = packageRun[1].toLowerCase();
      if (["test", "verify"].includes(name)) return "full-repository";
      suites.add(name);
      targeted = true;
      continue;
    }
    const runner = segment.match(/^(?:bun|node)\s+scripts\/run-bun-test\.m[jt]s(?:\s+(.*))?$/);
    if (runner) {
      if (/(?:^|\s)--all(?:\s|$)/.test(runner[1] ?? "") || !EXACT_TEST_FILE.test(runner[1] ?? "")) suites.add("test:all");
      targeted = true;
      continue;
    }
    const direct = segment.match(/^(?:node\s+--test|(?:npx|bunx|bun\s+x)?\s*vitest)(?:\s+(.*))?$/i);
    if (direct) {
      if (!EXACT_TEST_FILE.test(direct[1] ?? "")) return "full-repository";
      targeted = true;
    }
  }
  if (FULL_SUITES.every((suite) => suites.has(suite)) || [...COMPONENT_SUITES].every((suite) => suites.has(suite))) return "full-repository";
  return targeted ? "targeted" : "non-validation";
}

// The `.devloops` family in loader order.
const DEVLOOPS_FAMILY: string[] = DEVLOOPS_CONFIG_VARIANTS.map((variant: string) => `.devloops${variant}`);

interface ValidationPathRule {
  match: string | string[];
  surface?: string;
  commands: string[];
  gateSuites?: string[];
}
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;

/**
 * Read `validation.paths` from the first existing `.devloops` family file in
 * `<repoRoot>` (sync, schema-checked; `.json` parses as JSON, the rest as YAML).
 * An absent or malformed file yields no rules, so every path needs full
 * validation. `repoRoot` is required: no cwd-dependent lookup.
 */
export function readValidationPaths(repoRoot: string): ValidationPathRule[] {
  if (typeof repoRoot !== "string" || repoRoot === "") throw new TypeError("readValidationPaths requires an explicit repoRoot");
  try {
    const name = DEVLOOPS_FAMILY.find((candidate) => existsSync(join(repoRoot, candidate)));
    if (!name) return [];
    const parse: (text: string) => any = name.endsWith(".json") ? JSON.parse : parseYaml;
    const parsed = ValidationConfig.safeParse(parse(readFileSync(join(repoRoot, name), "utf8"))?.validation);
    return parsed.success ? parsed.data.paths ?? [] : [];
  } catch {
    return [];
  }
}

// The checkout's repo root, so the default lookup does not depend on the cwd.
function checkoutRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.cwd();
  }
}

/**
 * Union configured checks across mapped surfaces; unmapped, empty-command or
 * unsafe templated paths need full ownership. Without explicit `rules`, they come from the
 * checkout's `.devloops` `validation.paths` (first match wins) at the git repo
 * root, an author-local worker self-check. The gate refuses a checkout
 * `validation` block that differs from the base branch (ADR 0137), so a
 * gate-consumed command or `--suite` never comes from a checkout-only edit.
 */
export function resolveTargetedValidation(paths: string[], rules: ValidationPathRule[] = readValidationPaths(checkoutRoot())) {
  const full: { profile: string; commands: string[]; gateSuites: string[] } = { profile: "full-repository", commands: [], gateSuites: [] };
  if (!Array.isArray(paths) || paths.length === 0) return full;
  const checks = paths.map((path) => {
    if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("..") || path.includes("\\")) return null;
    const rule = rules.find(({ match }) => [match].flat().some((glob) => matchesGlob(path, glob)));
    if (!rule || rule.commands.length === 0) return null;
    const templated = rule.commands.some((command) => command.includes("{path}"));
    // A leading "-" on the path or any segment would read as an option to the command.
    if (templated && (!SAFE_PATH.test(path) || path.split("/").some((segment) => segment.startsWith("-")))) return null;
    const commands = rule.commands.map((command) => command.replaceAll("{path}", path));
    const gateSuites = [...(rule.gateSuites ?? []), ...commands.filter((c) => c.startsWith("bun run ")).map((c) => c.slice(8))];
    return { surface: rule.surface, commands, gateSuites };
  });
  if (checks.includes(null)) return full;
  const unique = (list: string[]) => [...new Set(list)].sort();
  // `checks.includes(null)` returned above.
  return { profile: "targeted", commands: unique(checks.flatMap((c) => c!.commands)), gateSuites: unique(checks.flatMap((c) => c!.gateSuites)) };
}

/**
 * The `--profile auto` selection shared by the gate resolver and the local record producer (ADR 0165):
 * a deleted path (a rename counts as one) selects full-repository validation, and so does any changed
 * path that has no gate suite of its own. Otherwise the gate suites of the mapped surfaces run.
 */
export function selectAutoValidation({ changedPaths, deletedPaths, validationPaths }: { changedPaths: string[]; deletedPaths: string[]; validationPaths?: ValidationPathRule[] }) {
  const full: { profile: string; gateSuites: string[] } = { profile: "full-repository", gateSuites: [] };
  if (deletedPaths.length > 0) return full;
  const selected = resolveTargetedValidation(changedPaths, validationPaths);
  const everyPathGated = changedPaths.every((path) => resolveTargetedValidation([path], validationPaths).gateSuites.length > 0);
  return selected.profile === "targeted" && selected.gateSuites.length > 0 && everyPathGated ? { profile: "targeted", gateSuites: selected.gateSuites } : full;
}
