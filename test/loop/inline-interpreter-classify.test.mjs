import assert from "node:assert/strict";
import { test } from "bun:test";
import { commandContainsInlineInterpreter } from "@dev-loops/core/loop/bash-command-classify";
import { decideBashGate } from "@dev-loops/core/claude/hook-decisions";

// OPS-NO-INLINE-INTERPRETER verdict table. perl/ruby/deno are outside the pinned toolchain and
// are recorded as deliberately uncovered (false).
const CASES = [
  ["node -e 'x'", true],
  ["node --eval 'x'", true],
  ["node - <<EOF", true],
  ["node scripts/x.mjs", false],
  ["python -c 'x'", true],
  ["python3 -c 'x'", true],
  ["python3 - <<EOF", true],
  ["python3 script.py", false],
  ["bun -e 'x'", true],
  ["bun --eval 'x'", true],
  ["bun -p '1'", true],
  ["bun --print '1'", true],
  ["bun '-e' x", true],
  ["bun \"--eval\" x", true],
  ["bun \\-e x", true],
  ["bun '-p' x", true],
  ["bun '-' <<EOF", true],
  ["node '-e' x", true],
  ["bun 'script.ts'", false],
  ["node 'script.mjs'", false],
  ["bun run build", false],
  ["bun script.ts", false],
  ["bun -", true],
  ["bun <<EOF", true],
  ["bun - <<EOF", true],
  ["FOO=1 /usr/local/bin/bun -e 'x'", true],
  ["env bun --cwd /w -e 'x'", true],
  ["bun --env-file .env -r ./pre.ts -p '1'", true],
  ["bun run - <<EOF", true],
  ["bun run --bun - <<EOF", true],
  ["bun run --silent - <<EOF", true],
  ["bun run --smol - <<EOF", true],
  ["bun run --silent -", true],
  ["bun run --bun -", true],
  ["bun run -e 'x'", true],
  ["bun run --eval 'x'", true],
  ["bun run -p 1", true],
  ["bun run --print=1", true],
  ["bun run -", true],
  ["echo x | bun run -", true],
  ["bun --console-depth 3 -e 'x'", true],
  ["bun --inspect-wait app.ts -p 3000", false],
  ["bun run test", false],
  ["bun run verify", false],
  ["bun run x", false],
  ["bun run scripts/x.mjs -e foo", false],
  ["bun test", false],
  ["bun install", false],
  ["bun scripts/x.mjs", false],
  ["bun x vitest", false],
  ["bun --cwd /w scripts/x.mjs -e foo", false],
  ["bun --env-file .env scripts/x.mjs", false],
  ["bun --cwd '/tmp/work tree' -e 'console.log(1)'", true],
  ["bun --cwd \"/tmp/work tree\" -p 1", true],
  ["bun --preload '/tmp/a b.ts' -e 'x'", true],
  ["bun --cwd '/tmp/work tree' scripts/x.mjs -e foo", false],
  ["bun run --silent typecheck -p tsconfig.json", false],
  ["bun run --bun typecheck -p tsconfig.json", false],
  ["bun --silent typecheck -p tsconfig.json", false],
  ["perl -e 'x'", false],
  ["ruby -e 'x'", false],
  ["deno eval 'x'", false],
  ["gh pr comment 1 --body-file - <<'EOF'\nthe hook refuses cat <<EOF then `node -e 1`\nEOF", true],
  ["gh issue comment 1 --body-file - <<'EOF'\nsee `python3 -c x`\n```\ncat <<X\nhi\nX\n```\nEOF", true],
  ["git commit -F - <<'EOF'\nfix: refuse `node -e`\n\nmention: python3 - <<EOF\nEOF", true],
  // issue 3786 B11: quoted text is inert in a pure pipeline of text readers; a quote that holds a separator is the case the raw split used to deny.
  ["grep -rn \"node -e\" skills | head -5", false],
  ["rg \"python3 -c\" docs | wc -l", false],
  ["grep -nE \"x|node -e y\" skills | head -5", false],
  ["rg \"a; python3 -c b\" docs | wc -l", false],
  ["rg --pre x \"python3 -c\" docs | wc -l", true],
  ["rg --pre=x \"python3 -c\" docs | wc -l", true],
  ["rg --pre x \"python3 -c\" docs", true],
  ["rg --pre-glob '*.gz' --pre x \"python3 -c\" docs | wc -l", true],
  ["rg -z \"node -e\" docs | wc -l", true],
  ["rg -nz \"node -e\" docs | wc -l", true],
  ["rg -zA3 \"node -e\" docs | wc -l", true],
  ["rg -0z \"x|node -e y\" docs | wc -l", true],
  ["rg --search-zip \"node -e\" docs | head -5", true],
  ["grep \"x\" f | node -e y", true],
  ["grep \"node -e\" skills | head -5; node -e y", true],
  ["grep -E \"x|node -e y\" skills && head -5 f", true],
  ["grep -E \"x|node -e y\" skills; head -5 f", true],
  ["grep -E \"x|node -e y\" skills || head -5 f", true],
];

test("inline interpreter verdict table", () => {
  for (const [command, expected] of CASES) {
    assert.equal(commandContainsInlineInterpreter(command), expected, command);
  }
});

const GATE = (command) => decideBashGate({ command, inManagedContext: true });

test("nested heredoc and ANSI-C quoted words fail closed (#2943 slice 2)", () => {
  assert.equal(commandContainsInlineInterpreter("cat <<B <<'A'\n$(python3 -c x)\nB\nA"), true);
  for (const [bin, opt, flag] of [["node", "--title", "-e"], ["python", "-W", "-c"], ["python3", "-W", "-c"], ["bun", "--cwd", "-e"]]) {
    const verdict = GATE(`${bin} ${opt} $'a\\' b' ${flag} x`);
    assert.equal(verdict.decision, "deny", bin);
    assert.match(verdict.reason, /^OPS-NO-INLINE-INTERPRETER/, bin);
  }
  assert.equal(commandContainsInlineInterpreter("node --title $'a\\' b' script.mjs"), false);
});

test("out-of-range ANSI-C code point does not throw and still denies (#3024)", () => {
  assert.equal(commandContainsInlineInterpreter(": $'\\U00110000'; node -e 1"), true);
});
