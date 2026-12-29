// The one import scanner of the review bundle and the developer brief.
import path from "node:path";

/** Source extensions an extensionless specifier can name, in the order of preference. */
export const SOURCE_EXTENSIONS = [".mjs", ".mts", ".js", ".cjs", ".ts"];

/**
 * The repo-relative file that a relative specifier of `fromRelPath` names in `existing`, or null.
 * Only a TypeScript importer reaches a `.ts` file without its extension or by a `.js` specifier.
 */
export function resolveRelativeImport(fromRelPath: string, specifier: string, existing: { has(file: string): boolean }) {
  if (!specifier.startsWith(".")) return null;
  const base = path.posix.join(path.posix.dirname(fromRelPath), specifier);
  if (base.startsWith("..")) return null; // escaped the repo root
  const typed = /\.m?ts$/u.test(fromRelPath);
  const extensions = typed ? SOURCE_EXTENSIONS : SOURCE_EXTENSIONS.filter((ext) => ext !== ".ts");
  const candidates = [base, ...extensions.map((ext) => base + ext), ...extensions.map((ext) => path.posix.join(base, `index${ext}`))];
  // TypeScript reads a `.js` specifier as the `.ts` source when both exist.
  if (typed && base.endsWith(".js")) candidates.unshift(`${base.slice(0, -3)}.ts`);
  return candidates.find((candidate) => existing.has(candidate)) ?? null;
}

// A string literal is an import specifier only when the code just before it is import syntax.
const IMPORT_PREFIX_RE = /(?:\bfrom|\bimport\s*\(?|\brequire\s*\(\s*)\s*$/u;

/** Relative specifiers named by real import/export/require syntax; comments, other strings and templates are skipped. */
export function relativeSpecifiers(source: string) {
  const specifiers: string[] = [];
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
