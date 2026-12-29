// The one import scanner of the review bundle and the developer brief.

// A string literal is an import specifier only when the code just before it is import syntax.
const IMPORT_PREFIX_RE = /(?:\bfrom|\bimport\s*\(?|\brequire\s*\(\s*)\s*$/u;

/** Relative specifiers named by real import/export/require syntax; comments, other strings and templates are skipped. */
export function relativeSpecifiers(source) {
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
