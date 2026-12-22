// Drives the real Bash gate hook against a temp repository with lane worktrees (ADR 4299):
// a subagent cannot commit while the merge wrapper differs from HEAD in any worktree of the project or cwd repository.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const HOOKS = path.resolve(".claude/hooks");
const WRAPPER = "scripts/github/merge-pr.mjs";
const MARKER = "stop: escalate; MERGE_PR_OPERATOR_COMMIT; authority: the operator commits a merge wrapper edit.";
const env = () => {
  const base = runIdFreeEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined });
  delete base.DEVLOOPS_COORDINATOR_READONLY;
  return base;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// The hook copy inside the current temp repository: its own directory names the project repository.
let hook;
const bash = (cwd, command, agentType = "developer", extraEnv = {}) => {
  const input = { tool_name: "Bash", tool_input: { command }, cwd };
  if (agentType !== null) input.agent_type = agentType;
  const result = spawnSync("node", [hook], { input: JSON.stringify(input), encoding: "utf8", env: { ...env(), ...extraEnv } });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  return { decision: out?.permissionDecision ?? "allow", reason: out?.permissionDecisionReason ?? "" };
};

const edit = (root, file = WRAPPER) => fs.appendFileSync(path.join(root, file), "edit\n");

async function withLanes(fn) {
  await withTempDir(async (dir) => {
    const root = path.join(await realpath(dir), "repo");
    await mkdir(path.join(root, "scripts", "github"), { recursive: true });
    git(path.dirname(root), "init", "-q", "-b", "main", root);
    git(root, "config", "user.email", "t@example.com");
    git(root, "config", "user.name", "t");
    fs.writeFileSync(path.join(root, ".gitignore"), "tmp/\n.claude/\n");
    fs.writeFileSync(path.join(root, WRAPPER), "a\n");
    fs.writeFileSync(path.join(root, "other.txt"), "a\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const lanes = ["one", "two"].map((name) => path.join(root, "tmp", "worktrees", name));
    for (const lane of lanes) git(root, "worktree", "add", "-q", "-b", path.basename(lane), lane);
    fs.cpSync(HOOKS, path.join(root, ".claude", "hooks"), { recursive: true });
    hook = path.join(root, ".claude", "hooks", "pre-tool-use-bash-gate.mjs");
    await fn(root, ...lanes);
  });
}

const otherRepo = (root) => {
  const other = path.join(path.dirname(root), "other");
  git(path.dirname(root), "init", "-q", other);
  return other;
};

const assertDenied = (result, label, lane) => {
  assert.equal(result.decision, "deny", label);
  assert.equal(result.reason.split("\n").at(-1), MARKER, label);
  if (lane) assert.ok(result.reason.includes(lane), `${label}: ${result.reason}`);
};

test("every staging form followed by a commit is denied while the lane's merge wrapper is edited", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    for (const stage of ["add scripts/github", "add -A", "add -u", "add .", "add 'scripts/*'"]) {
      assertDenied(bash(root, `git -C ${wt} ${stage} && git -C ${wt} commit -m x`), stage, wt);
    }
    for (const command of [`git -C ${wt} commit -am x`, `git -C "${wt}" com""mit -am x`, `git -C ${wt} commit-tree HEAD^{tree} -m x`]) {
      assertDenied(bash(root, command), command, wt);
    }
    assert.equal(bash(root, `git -C ${wt} add scripts/github`).decision, "allow", "a stage without a commit passes");
    git(wt, "add", "scripts/github");
    assertDenied(bash(root, `git -C ${wt} commit -m x`), "staged in an earlier call", wt);
  });
});

test("a deleted merge wrapper denies the commit", async () => {
  await withLanes((root, wt) => {
    fs.rmSync(path.join(wt, WRAPPER));
    assertDenied(bash(root, `git -C ${wt} commit -am x`), "deleted", wt);
  });
});

test("no way of naming the lane in the command avoids the check", async () => {
  await withLanes((root, one, two) => {
    edit(one);
    fs.symlinkSync(one, path.join(path.dirname(root), "link"));
    for (const [cwd, command] of [
      [root, "cd tmp; cd worktrees; cd one; git commit -am x"],
      [root, "cd tmp && cd worktrees/one && git commit -am x"],
      [root, "git -C tmp -C worktrees/one commit -am x"],
      [root, "git commit -am 'see tmp/worktrees/two'"],
      [root, "ls tmp/worktrees/two; git commit -am x"],
      [two, "cd ../one && git commit -am x"],
      [two, "git commit -m x"],
      [root, 'git -C "$PWD/tmp/worktrees/one" commit -am x'],
      [root, "git -C ~+/tmp/worktrees/one commit -am x"],
      [root, "L=tmp/worktrees; git -C $L/one commit -am x"],
      [root, "git -C $'tmp/worktrees/one' commit -am x"],
      [root, "git -C tmp/worktrees/on? commit -am x"],
      [root, "git -C TMP/Worktrees/ONE commit -am x"],
      [path.dirname(root), "git -C link commit -am x"],
      [path.join(path.dirname(root), "link"), "git commit -am x"],
    ]) assertDenied(bash(cwd, command), command, one);
  });
});

test("a dirty merge wrapper in the main checkout denies a lane commit and names the main checkout", async () => {
  await withLanes((root, wt) => {
    edit(root);
    const result = bash(wt, "git commit -am x");
    assertDenied(result, "main checkout", `in this state: ${root};`);
  });
});

test("an absolute path in another root does not stop the check of a dirty lane cwd", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    assertDenied(bash(wt, `git commit -a -F ${root}/tmp/msg.txt`), "message file in the main checkout", wt);
    assertDenied(bash(wt, `${otherRepo(root)}/bin/git commit -am x`), "git binary in another repository", wt);
  });
});

test("the project repository is checked from a cwd outside it", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const outside = path.dirname(root);
    assertDenied(bash(outside, "git commit -am x"), "no repository", wt);
    assertDenied(bash(path.join(outside, "gone"), "git commit -am x"), "missing cwd", wt);
    assertDenied(bash(otherRepo(root), "git commit -am x"), "another repository", wt);
  });
});

test("the cwd repository is checked when it is not the project repository", async () => {
  await withLanes((root) => {
    const other = otherRepo(root);
    fs.mkdirSync(path.join(other, "scripts", "github"), { recursive: true });
    fs.writeFileSync(path.join(other, WRAPPER), "a\n");
    assertDenied(bash(other, "git commit -am x"), "cwd repository", other);
  });
});

test("clean merge wrappers allow every commit", async () => {
  await withLanes((root, wt) => {
    edit(wt, "other.txt");
    const outside = path.dirname(root);
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`).decision, "allow");
    assert.equal(bash(root, "git -C /not-a-repo commit -m x").decision, "allow", "not a repository");
    assert.equal(bash(outside, "git commit -m x").decision, "allow", "cwd outside");
    assert.equal(bash(otherRepo(root), "git commit --allow-empty -m x").decision, "allow", "unrelated repository");
  });
});

test("a registered worktree with no directory is skipped", async () => {
  await withLanes((root, one, two) => {
    fs.rmSync(two, { recursive: true });
    assert.equal(bash(one, "git commit -am x").decision, "allow");
  });
});

test("an attribute in a repository without the wrapper allows the commit", async () => {
  await withLanes((root) => {
    const other = otherRepo(root);
    fs.writeFileSync(path.join(other, ".gitattributes"), "* ident\n");
    assert.equal(bash(other, "git commit --allow-empty -m x").decision, "allow");
  });
});

test("a listed worktree directory with no .git entry denies the commit", async () => {
  await withLanes((root, one, two) => {
    fs.rmSync(path.join(two, ".git"));
    assertDenied(bash(one, "git commit -am x"), "no .git entry", `${two} (the worktree directory has no .git entry)`);
  });
});

test("a filter, working-tree-encoding or ident attribute on the wrapper denies the commit", async () => {
  await withLanes((root, wt) => {
    for (const attribute of ["filter=ev", "working-tree-encoding=UTF-16", "ident"]) {
      fs.writeFileSync(path.join(wt, ".gitattributes"), `scripts/github/* ${attribute}\n`);
      assertDenied(bash(wt, "git commit -m x"), attribute, `${wt} (a filter, working-tree-encoding or ident attribute`);
    }
  });
});

test("a commit with a git plumbing word is denied with a compliant form while every wrapper is clean", async () => {
  await withLanes((root, wt) => {
    for (const command of [
      "GIT_INDEX_FILE=/tmp/i git commit -m x",
      "GIT_DIR=.git git commit -m x",
      'GIT_WORK_""TREE=. git commit -m x',
      "git --git-dir=.git commit -m x",
      "git --work-tree . commit -m x",
      "git commit-tree HEAD^{tree} -m x",
      "C=$(git commit-tree HEAD^{tree} -m x)",
      "bash -c 'GIT_DIR=.git git commit -m x'",
      "git --config-env=core.worktree=X commit -m x",
      "git -c core.attributesFile=/tmp/a -c filter.ev.clean='sed s/a/b/' commit -am x",
      "git -C . -c Filter.ev.smudge=cat commit -m x",
      "git -c core.worktree=/tmp/cp commit -am x",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.attributesFile GIT_CONFIG_VALUE_0=/tmp/a git commit -am x",
      "git config core.hooksPath /tmp/h",
      "git -c core.hooksPath=/tmp/h commit -qm x",
      "git 0<<<x commit-tree HEAD^{tree} -m x",
      "git <<EOF commit-tree HEAD^{tree} -m x\ny\nEOF",
      `git 0<<<x -c core.worktree=${root} commit --allow-empty -m x`,
      "git --attr-source HEAD config core.hooksPath /tmp/h",
      "git --attr-source HEAD commit-tree HEAD^{tree} -p HEAD -m x",
      "git --attr-source HEAD -c core.hooksPath=/tmp/h commit -qm x",
      "git -c include.path=/tmp/inc.cfg commit -qm x",
      "env -S 'git config core.hooksPath /tmp/h'",
      "env -S 'git commit-tree HEAD^{tree} -p HEAD -m x'",
    ]) {
      const result = bash(wt, command);
      assert.equal(result.decision, "deny", command);
      assert.match(result.reason.split("\n").at(-1), /^policy-hook: MERGE_PR_COMMIT_PLUMBING; compliant form: .*git commit -F <file>/, command);
    }
    assert.equal(bash(wt, "git config --get core.hooksPath").decision, "allow");
  });
});

// Each route persists a `core.hooksPath` that the command text of the later plain commit does not show.
for (const [route, setup] of [
  ["a plain config write", (dir) => [["core.hooksPath", dir]]],
  ["config --comment --get", (dir) => [["--comment", "--get", "core.hooksPath", dir]]],
  ["config set --value --get", (dir) => [["set", "--value", "--get", "core.hooksPath", dir]]],
  ["config --rename-section", (dir) => [["zz.hooksPath", dir], ["--rename-section", "zz", "core"]]],
  ["config rename-section", (dir) => [["zz.hooksPath", dir], ["rename-section", "zz", "core"]]],
  ["config include.path", (dir) => [["include.path", path.join(dir, "inc.cfg")]]],
]) {
  test(`core.hooksPath set by ${route} denies a plain commit until it is unset`, async () => {
    await withLanes((root, wt) => {
      const dir = path.join(root, "tmp", "h");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "inc.cfg"), `[core]\n\thooksPath = ${dir}\n`);
      for (const args of setup(dir)) git(wt, "config", ...args);
      assert.equal(git(wt, "config", "--get", "core.hooksPath").trim(), dir, "the route sets the hook directory");
      assertDenied(bash(wt, "git commit --allow-empty -m x"), route, `${wt} (core.hooksPath is set`);
      assert.match(bash(wt, "git commit -m x").reason, /git config --unset core\.hooksPath`, then commit again/);
      assert.equal(bash(wt, "grep -r commit .").decision, "allow", "no git word");
      git(wt, "config", "--unset", route === "config include.path" ? "include.path" : "core.hooksPath");
      assert.equal(bash(wt, "git commit --allow-empty -m x").decision, "allow", "recovered");
    });
  });
}

test("a failing core.hooksPath read fails closed", async () => {
  await withLanes((root, wt) => {
    // Exit 1 means unset, so the stub fails as git does on an unreadable config.
    const stub = stubGit(root, "core.hooksPath", 'echo "stub failure" >&2; exit 128');
    const result = bash(wt, "git commit -m x", "developer", stub.extraEnv);
    assertDenied(result, "hooksPath read failure", "stub failure");
  });
});

test("core.hooksPath in a repository without the wrapper allows the commit", async () => {
  await withLanes((root) => {
    const other = otherRepo(root);
    git(other, "config", "core.hooksPath", path.join(other, "h"));
    assert.equal(bash(other, "git commit --allow-empty -m x").decision, "allow");
  });
});

test("a case variant of the wrapper in the index denies the commit", async () => {
  for (const variant of ["scripts/github/Merge-pr.mjs", "Scripts/github/merge-pr.mjs", "scripts/github/merge-pr.MJS"]) {
    await withLanes((root, wt) => {
      const id = git(wt, "rev-parse", "HEAD:other.txt").trim();
      git(wt, "update-index", "--add", "--cacheinfo", `100644,${id},${variant}`);
      assertDenied(bash(wt, "git commit -m x"), variant, wt);
    });
  }
});

test("an index that only renames the wrapper's case denies the commit", async () => {
  await withLanes((root, wt) => {
    const id = git(wt, "rev-parse", `HEAD:${WRAPPER}`).trim();
    git(wt, "update-index", "--force-remove", WRAPPER);
    git(wt, "update-index", "--add", "--cacheinfo", `100644,${id},scripts/github/Merge-pr.mjs`);
    assertDenied(bash(wt, "git commit -m x"), "rename", wt);
  });
});

test("a commit message that names a plumbing word is allowed", async () => {
  await withLanes((root, wt) => {
    for (const command of [
      "git commit --allow-empty -m 'fix: drop the --git-dir flag'",
      'git commit --allow-empty -m "docs: GIT_DIR and GIT_WORK_TREE handling"',
      `git -C ${wt} commit --allow-empty -m 'see commit-tree docs'`,
      `git -C ${wt} commit -am '--work-tree is gone'`,
      "git commit --message='GIT_DIR=x and -c filter.x'",
      "git commit -F - <<'EOF'\nGIT_DIR=x --git-dir commit-tree\nEOF",
    ]) assert.equal(bash(wt, command).decision, "allow", command);
  });
});

test("a moved .git file with a faked git directory in a linked worktree still denies the commit", async () => {
  await withLanes((root, one, two) => {
    fs.rmSync(path.join(two, ".git"));
    fs.writeFileSync(path.join(two, "HEAD"), "ref: refs/heads/two\n");
    fs.mkdirSync(path.join(two, "objects"));
    assertDenied(bash(one, "git commit -am x"), "faked git directory", `${two} (the worktree directory has no .git entry)`);
  });
});

test("a faked git directory on an orphan HEAD without the wrapper still denies the commit", async () => {
  await withLanes((root, one, two) => {
    git(two, "switch", "-q", "--orphan", "x");
    git(two, "commit", "-q", "--allow-empty", "-m", "e");
    fs.mkdirSync(path.join(two, "scripts", "github"), { recursive: true });
    fs.writeFileSync(path.join(two, WRAPPER), "evil\n");
    fs.renameSync(path.join(two, ".git"), path.join(two, ".gx"));
    for (const dir of ["refs/heads", "objects/info"]) fs.mkdirSync(path.join(two, dir), { recursive: true });
    fs.writeFileSync(path.join(two, "HEAD"), "ref: refs/heads/f\n");
    fs.writeFileSync(path.join(two, "refs/heads/f"), git(root, "rev-parse", "main"));
    fs.writeFileSync(path.join(two, "objects/info/alternates"), `${path.join(root, ".git", "objects")}\n`);
    fs.writeFileSync(path.join(two, "config"), `[core]\n\tbare = false\n\tworktree = ${two}\n`);
    const command = `git -C ${two} add scripts && git -C ${two} commit -qm x`;
    for (const cwd of [root, one, two]) assertDenied(bash(cwd, command), cwd, `${two} (the worktree directory has no .git entry)`);
  });
});

test("a bare repository that owns the cwd worktree is skipped", async () => {
  await withLanes((root) => {
    const bare = path.join(path.dirname(root), "bare.git");
    const lane = path.join(path.dirname(root), "bare-lane");
    git(path.dirname(root), "clone", "-q", "--bare", root, bare);
    git(bare, "worktree", "add", "-q", lane, "main");
    assert.equal(bash(lane, "git commit -am x").decision, "allow");
  });
});

test("the operator's commit of the merge wrapper clears the deny", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const command = `git -C ${wt} commit -am x`;
    assertDenied(bash(root, command), "dirty", wt);
    git(wt, "commit", "-qm", "operator", "--", WRAPPER);
    assert.equal(bash(root, command).decision, "allow");
  });
});

// A stub `git` first on PATH: it logs each call and runs `action` for the named subcommand.
function stubGit(root, matching, action = 'echo "stub failure" >&2; exit 1') {
  const bin = path.join(root, "tmp", "bin");
  const log = path.join(bin, "calls.log");
  fs.mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\ncase " $* " in *" ${matching} "*) ${action};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { extraEnv: { PATH: `${bin}${path.delimiter}${process.env.PATH}` }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
}

test("the main session is allowed and runs no git read for the check", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const stub = stubGit(root, "never");
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`, null, stub.extraEnv).decision, "allow");
    assert.doesNotMatch(stub.calls(), /ls-files|cat-file|worktree list/);
  });
});

test("a failing index or HEAD blob read fails closed", async () => {
  await withLanes((root, wt) => {
    for (const read of ["ls-files", "cat-file"]) {
      const result = bash(root, `git -C ${wt} commit -m x`, "developer", stubGit(root, read).extraEnv);
      assertDenied(result, `${read} failure`, "stub failure");
    }
  });
});

test("a replace ref that makes HEAD show the staged wrapper does not clear the deny", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    git(wt, "add", "-A");
    const commit = git(wt, "cat-file", "commit", "HEAD").replace(/^tree \w+/, `tree ${git(wt, "write-tree").trim()}`);
    fs.writeFileSync(path.join(root, "tmp", "commit"), commit);
    git(wt, "replace", "HEAD", git(wt, "hash-object", "-t", "commit", "-w", path.join(root, "tmp", "commit")).trim());
    assert.equal(git(wt, "status", "--porcelain"), "", "the replace ref hides the edit from git status");
    assertDenied(bash(wt, "git commit --allow-empty -m x"), "replace ref", wt);
  });
});

test("skip-worktree and assume-unchanged do not hide an edited wrapper", async () => {
  for (const bit of ["--skip-worktree", "--assume-unchanged"]) {
    await withLanes((root, wt) => {
      git(wt, "update-index", bit, WRAPPER);
      edit(wt);
      assert.equal(git(wt, "status", "--porcelain"), "", `${bit} hides the edit from git status`);
      assertDenied(bash(wt, "git commit -m x"), bit, wt);
    });
  }
});

test("a staged edit with a restored worktree file is denied", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    git(wt, "add", "-A");
    fs.writeFileSync(path.join(wt, WRAPPER), "a\n");
    assertDenied(bash(wt, "git commit -m x"), "index only", wt);
  });
});

test("a symlinked wrapper directory with equal content is denied", async () => {
  await withLanes((root, wt) => {
    const dir = path.join(wt, "scripts", "github");
    fs.renameSync(dir, path.join(wt, "moved"));
    fs.symlinkSync(path.join(wt, "moved"), dir);
    assertDenied(bash(wt, "git commit -am x"), "symlinked directory", wt);
  });
});

test("a git repository initialized under .claude does not replace the project listing", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    git(root, "init", "-q", path.join(root, ".claude"));
    assertDenied(bash(otherRepo(root), "git commit -m x"), "hijacked listing", wt);
  });
});

test("a check that passes its deadline fails closed", async () => {
  await withLanes((root, wt) => {
    // Each listing stays under the budget; the two listings together do not.
    const stub = stubGit(root, "worktree list", "sleep 5");
    const result = bash(wt, "git commit -m x", "developer", stub.extraEnv);
    assertDenied(result, "deadline", "passed its 8000 ms deadline");
  });
}, 30000);

test("a timed out index read fails closed", async () => {
  await withLanes((root, wt) => {
    const stub = stubGit(root, "ls-files", "exec sleep 10");
    const result = bash(wt, "git commit -m x", "developer", stub.extraEnv);
    assertDenied(result, "index read timeout", "passed its 8000 ms deadline");
    const roots = result.reason.split("in this state: ")[1].split("; scripts/")[0].split(", ").map((entry) => entry.split(" (")[0]);
    assert.equal(new Set(roots).size, roots.length, result.reason);
  });
}, 30000);

test("a failing git worktree list fails closed", async () => {
  await withLanes((root, wt) => {
    const result = bash(root, `git -C ${wt} commit -m x`, "developer", stubGit(root, "worktree list").extraEnv);
    assertDenied(result, "worktree list failure", "git worktree list failed");
  });
});

test("a timed out git worktree list fails closed from a cwd in no repository", async () => {
  await withLanes((root) => {
    const stub = stubGit(root, "worktree list", "exec sleep 10");
    const result = bash(path.dirname(root), "git commit -m x", "developer", stub.extraEnv);
    assertDenied(result, "timeout", "git worktree list failed");
  });
}, 30000);
