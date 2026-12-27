// U6: with a file in the place of `.pi/runner-coordination`, the claim commands of the released v1
// launcher and of an old lane worktree fail and change nothing. It works in a disposable consumer
// repository and a disposable clone. A fake `gh` (the fake GitHub of the round test) records each call
// and each write. The merge command is not run.
// Each command also runs without the block (the control), which shows how far it gets there.
// Run in a checkout (needs git and network for `npm install`):
//   node scripts/controller/probes/u6-claim-block.mts [--released 1.3.0] [--source <git checkout>] [--work <folder>]
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { discard, must, options, repoRoot, report, run, scratch } from "./_probe.mts";

const flags = options();
const version = flags.released ?? "1.3.0";
const dir = scratch("u6", flags.work);
discard(dir);
const fake = await import(pathToFileURL(path.join(repoRoot, "test/_github-fake.mjs")).href);
const released = path.join(dir, "released");
// The layout of an installed plugin: `bin/dev-loops-run` beside `node_modules/dev-loops`.
mkdirSync(path.join(released, "bin"), { recursive: true });
writeFileSync(path.join(released, "package.json"), '{ "type": "module" }\n');
must("npm", ["install", "--prefix", released, "--ignore-scripts", "--no-audit", "--no-fund", `dev-loops@${version}`], { timeout: 600_000 });
const installed = path.join(released, "node_modules/dev-loops");
const launcher = path.join(released, "bin/dev-loops-run");
copyFileSync(path.join(installed, ".claude/bin/dev-loops-run"), launcher);

const git = (cwd: string, ...args: string[]) => must("git", ["-C", cwd, "-c", "user.name=probe", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false", ...args]);
const consumer = path.join(dir, "consumer");
must("git", ["init", "-q", consumer]);
git(consumer, "commit", "-q", "--allow-empty", "-m", "probe");
// The gate commands resolve the default branch before they read a claim.
git(consumer, "update-ref", "refs/remotes/origin/main", "HEAD");
git(consumer, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
const clone = path.join(dir, "clone");
must("git", ["clone", "-q",flags.source ?? repoRoot, clone]);
const lane = path.join(clone, "tmp/lane");
git(clone, "worktree", "add", "-q", "--detach", lane, `v${version}`);
symlinkSync(path.join(released, "node_modules"), path.join(clone, "node_modules"));
mkdirSync(path.join(dir, "home"));

const target = ["--repo", "probe/repo", "--pr", "1"];
const coordination = (command: string, ...extra: string[]) => ["cli/index.mjs", "loop", "runner-coordination", command, ...target, ...extra];
const verdict = (gate: string, head: string) => [
  "scripts/github/upsert-checkpoint-verdict.mjs", ...target, "--head-sha", head, "--gate", gate,
  "--verdict", "clean", "--findings-summary", "probe", "--inline-reason", "probe", "--next-action", "probe",
  "--findings-severity-counts", '{"high":0,"medium":0,"low":0,"question":0,"nit":0}',
];
const commands = (head: string): [string, string[]][] => [
  ...["status", "claim", "takeover", "assert", "release", "handoff"].map((name): [string, string[]] => [name, coordination(name, ...(name === "status" ? [] : ["--run-id", "probe-run"]))]),
  ["assert --require-existing", coordination("assert", "--run-id", "probe-run", "--require-existing")],
  ["gate evidence", ["scripts/github/detect-checkpoint-evidence.mjs", ...target]],
  ["draft_gate verdict post", verdict("draft_gate", head)],
  ["review verdict post", verdict("review", head)],
];

// A PR body that passes as its own spec, so the draft_gate control can post.
const body = ["Objective", "In scope", "Explicit non-goals", "Acceptance criteria", "Definition of done", "Open questions/risks"]
  .map((title) => `## ${title}\n\n- [ ] probe\n`)
  .join("\n");

/** Every file below `root` with a content hash, without git data, linked modules and `tmp/` logs. */
function snapshot(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => ({ file: path.relative(root, path.join(entry.parentPath, entry.name)), entry }))
    .filter(({ file }) => !/(^|\/)(\.git|node_modules|tmp)(\/|$)/.test(file))
    .map(({ file, entry }) => `${file} ${entry.isFile() ? createHash("sha256").update(readFileSync(path.join(root, file))).digest("hex") : "-"}`)
    .sort();
}

// The error of a command that cannot use the claim store. The control must not show it.
const claimError = /ENOTDIR|EEXIST|runner coordination/i;
const claims: [string, boolean, string?][] = [];
for (const [where, root, cwd] of [["released launcher", consumer, consumer], ["old lane worktree", clone, lane]] as const) {
  const claimPath = path.join(root, ".pi/runner-coordination");
  const head = git(cwd, "rev-parse", "HEAD");
  for (const [name, args] of commands(head)) {
    const call = () => {
      const github = fake.installFakeGh(path.join(dir, "github"), fake.createGitHubState({
        repo: "probe/repo",
        pr: {
          number: 1, title: "probe", body, state: "OPEN", isDraft: true, url: "https://github.com/probe/repo/pull/1",
          headRefName: "probe", headRefOid: head, baseRefName: "main", baseRefOid: head, isCrossRepository: false, labels: [],
          closingIssuesReferences: [], author: { login: "author" }, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", files: [],
        },
        checks: [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
      }));
      const env = { PATH: `${github.binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: path.join(dir, "home"), DEVLOOPS_RUN_ID: "probe-run", DEV_LOOPS_GH_STUB: "1" };
      // A consumer repository names the script of the installed package by its absolute path, so that
      // no checkout above the work folder can supply the code. A lane supplies its own by a relative path.
      const entry = root === consumer ? path.join(installed, args[0] as string) : (args[0] as string);
      const result = run(process.execPath, [launcher, "--repo-root", cwd, entry, ...args.slice(1)], { cwd, env });
      const state = github.read();
      const error = `${result.stderr}\n${result.stdout}`.split("\n").filter((line) => !line.startsWith("dev-loops-run: skipping")).join(" ").replaceAll(dir, "<work>").trim();
      return { exit: result.exit, error, writes: state.writes.map((write: { type: string }) => write.type) as string[], unknown: state.unknown.length as number };
    };
    rmSync(claimPath, { recursive: true, force: true });
    mkdirSync(claimPath, { recursive: true });
    const control = call();
    rmSync(claimPath, { recursive: true, force: true });
    writeFileSync(claimPath, "v2 owns the claims of this checkout\n");
    const files = () => [...snapshot(cwd), ...(root === cwd ? [] : snapshot(path.join(root, ".pi")))];
    const before = files();
    const blocked = call();
    const unchanged = files().join() === before.join();
    const named = claimError.test(blocked.error);
    const controlNamed = claimError.test(control.error);
    claims.push([
      `${where}: ${name} fails at the claim store and changes nothing`,
      blocked.exit !== 0 && named && !controlNamed && unchanged && blocked.writes.length === 0,
      `control: exit ${control.exit}, writes [${control.writes}], unknown gh ${control.unknown}${controlNamed ? ", claim error yes" : ""}; blocked: exit ${blocked.exit}, writes [${blocked.writes}], unknown gh ${blocked.unknown}, claim error ${named ? "yes" : "no"}, files ${unchanged ? "unchanged" : "CHANGED"}`,
    ]);
    if (!named) console.log(`${where} ${name}\n  control: ${control.error.slice(0, 500)}\n  blocked: ${blocked.error.slice(0, 500)}`);
  }
}
report("U6", { released: version, git: must("git", ["--version"]).replace("git version ", "") }, claims);
