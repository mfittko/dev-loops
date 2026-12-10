// CLI-CHECKOUT-DELEGATION: an installed CLI runs the source checkout's CLI for gate, loop and pr.
import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { delegationStdio, findSkewedCheckout, runCli, withSigintGuard } from "../cli/index.mjs";
import { checkoutDelegationRefusal } from "../scripts/lib/checkout-delegation-refusal.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoots = [];
afterAll(() => { for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true }); });

function makeCheckout(entrySource, version = "9.9.9") {
  const root = mkdtempSync(path.join(tmpdir(), "devloops-delegation-"));
  tmpRoots.push(root);
  mkdirSync(path.join(root, "cli"));
  mkdirSync(path.join(root, "scripts"));
  mkdirSync(path.join(root, ".git")); // a main worktree: the trust rule honors it
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "dev-loops", version }));
  writeFileSync(path.join(root, "cli/index.mjs"), entrySource);
  return root;
}

function git(cwd, ...args) {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "ignore" });
}

// A real repository with one commit. `files` maps relative paths to contents.
function makeRepo(files) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "devloops-repo-")));
  tmpRoots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  return root;
}

function addWorktree(main) {
  const wt = path.join(path.dirname(main), `${path.basename(main)}-wt`);
  git(main, "worktree", "add", "-q", "--detach", wt);
  tmpRoots.push(wt);
  return wt;
}

const imitation = () => ({
  "package.json": JSON.stringify({ name: "dev-loops", version: "6.6.6" }),
  "cli/index.mjs": ECHO_ENTRY,
  "scripts/.keep": "",
});

const ECHO_ENTRY = `
console.log(JSON.stringify({ argv: process.argv.slice(2), delegated: process.env.DEVLOOPS_CHECKOUT_DELEGATED === "1" }));
`;

const SKIP_REASON = ": it looks like a dev-loops checkout, but it is not a main worktree and not a linked worktree of a dev-loops main worktree";

function writeImitation(dir) {
  for (const [rel, text] of Object.entries(imitation())) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

// A fresh directory that imitates a checkout and has no git entry yet.
function makeImitation() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "devloops-imitation-")));
  tmpRoots.push(dir);
  writeImitation(dir);
  return dir;
}

// `tree` imitates a checkout that the rule skips: nothing is returned and stderr names `tree`.
function expectSkipped(tree) {
  const stderr = collector();
  assert.equal(findSkewedCheckout(tree, stderr), null);
  assert.ok(stderr.text.includes(`skipping ${tree}${SKIP_REASON}`), stderr.text);
}

function collector() {
  let text = "";
  return { write: (chunk) => { text += chunk; }, get text() { return text; } };
}

async function run(argv, cwd, extra = {}) {
  const stdout = collector();
  const stderr = collector();
  const code = await runCli({ argv, cwd, stdout, stderr, env: {}, ...extra });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test("loop startup delegates to the checkout and names both versions", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop", "startup", "--issue", "1"], root);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), { argv: ["loop", "startup", "--issue", "1"], delegated: true });
  assert.match(result.stderr, /version skew: installed \S+, checkout 9\.9\.9;/);
  assert.match(result.stderr, /CLI-CHECKOUT-DELEGATION/);
});

test("a flag the installed CLI would not know reaches the checkout unchanged", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop", "startup", "--unknown-flag", "x"], root);
  assert.deepEqual(JSON.parse(result.stdout).argv, ["loop", "startup", "--unknown-flag", "x"]);
});

test("gate and pr categories delegate", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  for (const argv of [["gate", "consolidate-fanin"], ["loop", "gate-coordination"], ["pr", "ready-for-review"]]) {
    const result = await run(argv, root);
    assert.deepEqual(JSON.parse(result.stdout), { argv, delegated: true });
  }
});

test("a nested working directory finds the checkout", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const nested = path.join(root, "a/b");
  mkdirSync(nested, { recursive: true });
  const result = await run(["loop", "startup"], nested);
  assert.equal(JSON.parse(result.stdout).delegated, true);
});

test("other categories are not delegated", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["--version"], root);
  assert.match(result.stdout, /^dev-loops /);
  assert.equal(result.stderr, "");
});

test("DEVLOOPS_CHECKOUT_DELEGATED skips delegation", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop"], root, { env: { DEVLOOPS_CHECKOUT_DELEGATED: "1" } });
  assert.doesNotMatch(result.stdout, /"delegated"/);
  assert.doesNotMatch(result.stderr, /CLI-CHECKOUT-DELEGATION/);
});

test("the running checkout does not delegate to itself", () => {
  assert.equal(findSkewedCheckout(REPO_ROOT), null);
  assert.equal(findSkewedCheckout(path.join(REPO_ROOT, "cli")), null);
});

test("the checkout exit status is returned", async () => {
  const root = makeCheckout(`process.exit(7);`);
  assert.equal((await run(["pr", "x"], root)).code, 7);
});

test("a checkout CLI that cannot run names the rerun command", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop", "startup"], root, { execPath: "/nonexistent/node" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /cli_version_skew: installed \S+, checkout 9\.9\.9; the checkout CLI did not start/);
  assert.match(result.stderr, /Rerun: dev-loops-run --repo-root .+ cli\/index\.mjs loop startup/);
});

test("rerun hint quotes args with spaces", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop", "startup", "--note", "a b"], root, { execPath: "/nonexistent/node" });
  assert.match(result.stderr, /--note 'a b'/);
});

test("rerun hint is shell-safe for the root and every argument", () => {
  const hint = (root, argv) => checkoutDelegationRefusal({ installed: "1", checkoutVersion: "2", root, code: "ENOENT", argv });
  assert.match(hint("/a/b/dev-loops", ["startup", "--issue=1"]), /--repo-root \/a\/b\/dev-loops cli\/index\.mjs startup --issue=1$/);
  assert.match(hint("/Users/a/My Repos/dev-loops", []), /--repo-root '\/Users\/a\/My Repos\/dev-loops' cli/);
  assert.match(hint("/r", ["$(id)", "cost $5", "`id`"]), / '\$\(id\)' 'cost \$5' '`id`'$/);
  assert.match(hint("/r", ["it's"]), / 'it'\\''s'$/);
  assert.match(hint("/r", [""]), / ''$/);
});

test("equal installed and checkout versions delegate without a skew notice", async () => {
  const { version } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const root = makeCheckout(ECHO_ENTRY, version);
  const result = await run(["loop", "startup"], root);
  assert.equal(JSON.parse(result.stdout).delegated, true);
  assert.doesNotMatch(result.stderr, /version skew/);
});

test("findSkewedCheckout walks past an incomplete or malformed inner package.json", () => {
  const outer = makeCheckout(ECHO_ENTRY);
  const noCli = path.join(outer, "a");
  const malformed = path.join(noCli, "b");
  mkdirSync(malformed, { recursive: true });
  writeFileSync(path.join(noCli, "package.json"), JSON.stringify({ name: "dev-loops", version: "1.0.0" }));
  writeFileSync(path.join(malformed, "package.json"), "{ not json");
  assert.equal(findSkewedCheckout(malformed)?.root, realpathSync(outer));
});

test("findSkewedCheckout ignores a package that is not named dev-loops", () => {
  const foreign = mkdtempSync(path.join(tmpdir(), "devloops-foreign-"));
  tmpRoots.push(foreign);
  mkdirSync(path.join(foreign, "cli"));
  writeFileSync(path.join(foreign, "package.json"), JSON.stringify({ name: "my-app", version: "1.0.0" }));
  writeFileSync(path.join(foreign, "cli/index.mjs"), ECHO_ENTRY);
  assert.equal(findSkewedCheckout(foreign), null);
  const noName = path.join(foreign, "x");
  mkdirSync(path.join(noName, "cli"), { recursive: true });
  writeFileSync(path.join(noName, "package.json"), JSON.stringify({ version: "1.0.0" }));
  writeFileSync(path.join(noName, "cli/index.mjs"), ECHO_ENTRY);
  assert.equal(findSkewedCheckout(noName), null);
});

test("findSkewedCheckout finds a dev-loops checkout above an inner foreign package", () => {
  const outer = makeCheckout(ECHO_ENTRY);
  const inner = path.join(outer, "inner");
  mkdirSync(path.join(inner, "cli"), { recursive: true });
  writeFileSync(path.join(inner, "package.json"), JSON.stringify({ name: "my-app", version: "1.0.0" }));
  writeFileSync(path.join(inner, "cli/index.mjs"), ECHO_ENTRY);
  assert.equal(findSkewedCheckout(inner)?.root, realpathSync(outer));
});

test("trust rule: a linked worktree of another repository that imitates a checkout is skipped", async () => {
  const wt = addWorktree(makeRepo({ "README.md": "consumer" }));
  mkdirSync(path.join(wt, "cli"), { recursive: true });
  mkdirSync(path.join(wt, "scripts"), { recursive: true });
  writeFileSync(path.join(wt, "package.json"), JSON.stringify({ name: "dev-loops", version: "6.6.6" }));
  writeFileSync(path.join(wt, "cli/index.mjs"), ECHO_ENTRY);
  expectSkipped(wt);
  const result = await run(["loop", "startup"], wt);
  assert.doesNotMatch(result.stdout, /"delegated"/);
});

test("trust rule: an imitating subdirectory of a worktree of another repository is skipped", () => {
  const wt = addWorktree(makeRepo({ "README.md": "consumer" }));
  const sub = path.join(wt, "sub");
  for (const [rel, text] of Object.entries(imitation())) {
    mkdirSync(path.dirname(path.join(sub, rel)), { recursive: true });
    writeFileSync(path.join(sub, rel), text);
  }
  const stderr = collector();
  assert.equal(findSkewedCheckout(sub, stderr), null);
  assert.match(stderr.text, /skipping .*sub:/);
});

test("trust rule: a subdirectory of a linked worktree of a dev-loops repository finds the worktree root", () => {
  const wt = addWorktree(makeRepo(imitation()));
  const sub = path.join(wt, "sub");
  for (const [rel, text] of Object.entries(imitation())) {
    mkdirSync(path.dirname(path.join(sub, rel)), { recursive: true });
    writeFileSync(path.join(sub, rel), text);
  }
  const stderr = collector();
  assert.equal(findSkewedCheckout(sub, stderr)?.root, realpathSync(wt));
  assert.match(stderr.text, /skipping .*sub:/);
});

test("trust rule: a tree whose .git is a symlink to a directory is skipped", () => {
  const tree = makeImitation();
  const real = path.join(path.dirname(tree), `${path.basename(tree)}-realgit`);
  mkdirSync(real);
  tmpRoots.push(real);
  symlinkSync(real, path.join(tree, ".git"));
  expectSkipped(tree);
});

test("trust rule: a .git symlink to a valid gitdir file of a dev-loops worktree is skipped", () => {
  const wt = addWorktree(makeRepo(imitation()));
  renameSync(path.join(wt, ".git"), path.join(wt, "pointer"));
  symlinkSync(path.join(wt, "pointer"), path.join(wt, ".git"));
  expectSkipped(wt);
});

test("trust rule: a linked worktree of a bare repository is skipped although its parent imitates a checkout", () => {
  const root = makeImitation();
  const seed = path.join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q");
  git(seed, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "clone", "-q", "--bare", seed, "r.git");
  const wt = path.join(root, "w");
  git(path.join(root, "r.git"), "worktree", "add", "-q", "--detach", wt);
  writeImitation(wt);
  expectSkipped(wt);
});

test("trust rule: a .git file without a gitdir line, or empty, is skipped", () => {
  for (const text of ["not a pointer\n", ""]) {
    const tree = makeImitation();
    writeFileSync(path.join(tree, ".git"), text);
    expectSkipped(tree);
  }
});

test("trust rule: a .git file whose gitdir has no commondir file is skipped", () => {
  const tree = makeImitation();
  const gitdir = path.join(tree, "gitdir-without-commondir");
  mkdirSync(gitdir);
  writeFileSync(path.join(tree, ".git"), `gitdir: ${gitdir}\n`);
  expectSkipped(tree);
});

test("trust rule: a relative gitdir line with trailing spaces and CRLF still honors the worktree of a dev-loops repository", () => {
  const wt = addWorktree(makeRepo(imitation()));
  const gitdir = readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
  writeFileSync(path.join(wt, ".git"), `gitdir: ${path.relative(wt, gitdir)}  \r\n`);
  const stderr = collector();
  assert.equal(findSkewedCheckout(wt, stderr)?.root, realpathSync(wt));
  assert.equal(stderr.text, "");
});

test("inherited delegation registers a SIGINT listener only during the spawn", () => {
  const before = process.listenerCount("SIGINT");
  let during = null;
  withSigintGuard("inherit", () => { during = process.listenerCount("SIGINT"); });
  assert.equal(during, before + 1);
  assert.equal(process.listenerCount("SIGINT"), before);
  withSigintGuard(["ignore", "pipe", "pipe"], () => { during = process.listenerCount("SIGINT"); });
  assert.equal(during, before);
});

test("checkout output over the buffer is child_output_too_large without a rerun hint", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const result = await run(["loop", "startup"], root, { spawnMaxBuffer: 1 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /child_output_too_large/);
  assert.doesNotMatch(result.stderr, /Rerun/);
});

test("delegation inherits stdio only for the real process streams", () => {
  assert.equal(delegationStdio(process.stdout, process.stderr), "inherit");
  assert.deepEqual(delegationStdio(collector(), process.stderr), ["ignore", "pipe", "pipe"]);
});

test("the delegation guard is removed from process.env but still skips delegation", async () => {
  const root = makeCheckout(ECHO_ENTRY);
  const prior = process.env.DEVLOOPS_CHECKOUT_DELEGATED;
  try {
    process.env.DEVLOOPS_CHECKOUT_DELEGATED = "1";
    const stdout = collector();
    await runCli({ argv: ["--version"], cwd: root, stdout, stderr: collector() });
    assert.equal(process.env.DEVLOOPS_CHECKOUT_DELEGATED, undefined);
    process.env.DEVLOOPS_CHECKOUT_DELEGATED = "1";
    const out = collector();
    await runCli({ argv: ["loop"], cwd: root, stdout: out, stderr: collector() });
    assert.doesNotMatch(out.text, /"delegated"/);
    assert.equal(process.env.DEVLOOPS_CHECKOUT_DELEGATED, undefined);
  } finally {
    if (prior === undefined) delete process.env.DEVLOOPS_CHECKOUT_DELEGATED;
    else process.env.DEVLOOPS_CHECKOUT_DELEGATED = prior;
  }
});
