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

// A `/` after one of these starts a regex literal; after anything else it divides.
// shortcut: a regex right after `)` reads as code; take a parser when that hides an import.
const REGEX_PREFIX_RE = /(?:[=(,;:!&|?{}[+\-*%^~<>]|(?<![\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await))$/u;

/** The index after the regex literal at `start`, or -1 when the line holds no closing `/`. */
function regexEnd(source: string, start: number) {
  let inClass = false;
  for (let i = start + 1; i < source.length && source[i] !== "\n"; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === "[") inClass = true;
    else if (source[i] === "]") inClass = false;
    else if (source[i] === "/" && !inClass) return i + 1;
  }
  return -1;
}

/** Relative specifiers named by real import/export/require syntax; comments, regex literals, other strings and template text are skipped. */
export function relativeSpecifiers(source: string) {
  const specifiers: string[] = [];
  const braces: boolean[] = []; // true: the brace opened a template substitution, which is code
  let code = "";
  let i = 0;
  // Skips template text from `from`; stops after the closing backtick or the next `${`.
  const skipTemplate = (from: number) => {
    let j = from;
    while (j < source.length && source[j] !== "`") {
      if (source[j] === "$" && source[j + 1] === "{") {
        braces.push(true);
        code += ";";
        return j + 2;
      }
      j += source[j] === "\\" ? 2 : 1;
    }
    code += '""';
    return j + 1;
  };
  const regexAt = (start: number) => {
    const tail = code.trimEnd().slice(-11);
    return tail === "" || REGEX_PREFIX_RE.test(tail) ? regexEnd(source, start) : -1;
  };
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      code += " ";
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== ch && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
      const text = source.slice(i + 1, j);
      if (text.startsWith(".") && IMPORT_PREFIX_RE.test(code)) specifiers.push(text);
      code += '""';
      i = j + 1;
    } else if (ch === "`") {
      i = skipTemplate(i + 1);
    } else if (ch === "}" && braces.pop()) {
      i = skipTemplate(i + 1);
    } else if (ch === "/" && regexAt(i) !== -1) {
      i = regexEnd(source, i);
      code += '""';
    } else {
      if (ch === "{") braces.push(false);
      code += ch;
      i += 1;
    }
  }
  return specifiers;
}
