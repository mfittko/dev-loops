// Drives the real Bash gate hook against a temp repository with lane worktrees (ADR 4299):
// a subagent cannot commit in a worktree while the merge wrapper there differs from HEAD.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { runIdFreeEnv, withTempDir } from "../_helpers.mjs";

const BASH_HOOK = path.resolve(".claude/hooks/pre-tool-use-bash-gate.mjs");
const WRAPPER = "scripts/github/merge-pr.mjs";
const MARKER = "stop: escalate; MERGE_PR_OPERATOR_COMMIT; authority: the operator commits a merge wrapper edit.";
const env = () => {
  const base = runIdFreeEnv({ GIT_DIR: undefined, GIT_WORK_TREE: undefined });
  delete base.DEVLOOPS_COORDINATOR_READONLY;
  return base;
};
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { env: env(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const bash = (cwd, command, agentType = "developer", extraEnv = {}) => {
  const input = { tool_name: "Bash", tool_input: { command }, cwd };
  if (agentType !== null) input.agent_type = agentType;
  const result = spawnSync("node", [BASH_HOOK], { input: JSON.stringify(input), encoding: "utf8", env: { ...env(), ...extraEnv } });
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
    fs.writeFileSync(path.join(root, ".gitignore"), "tmp/\n");
    fs.writeFileSync(path.join(root, WRAPPER), "a\n");
    fs.writeFileSync(path.join(root, "other.txt"), "a\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
    const lanes = ["one", "two"].map((name) => path.join(root, "tmp", "worktrees", name));
    for (const lane of lanes) git(root, "worktree", "add", "-q", "-b", path.basename(lane), lane);
    await fn(root, ...lanes);
  });
}

const assertDenied = (result, label) => {
  assert.equal(result.decision, "deny", label);
  assert.equal(result.reason.split("\n").at(-1), MARKER, label);
};

test("every staging form followed by a commit is denied while the lane's merge wrapper is edited", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    for (const stage of ["add scripts/github", "add -A", "add -u", "add .", "add 'scripts/*'"]) {
      assertDenied(bash(root, `git -C ${wt} ${stage} && git -C ${wt} commit -m x`), stage);
    }
    for (const command of [`git -C ${wt} commit -am x`, `git -C "${wt}" com""mit -am x`, `git -C ${wt} commit-tree HEAD^{tree} -m x`]) {
      assertDenied(bash(root, command), command);
    }
    assert.equal(bash(root, `git -C ${wt} add scripts/github`).decision, "allow", "a stage without a commit passes");
    git(wt, "add", "scripts/github");
    const second = bash(root, `git -C ${wt} commit -m x`);
    assertDenied(second, "staged in an earlier call");
    assert.ok(second.reason.includes(wt), second.reason);
  });
});

test("a deleted merge wrapper denies the commit", async () => {
  await withLanes((root, wt) => {
    fs.rmSync(path.join(wt, WRAPPER));
    assertDenied(bash(root, `git -C ${wt} commit -am x`), "deleted");
  });
});

test("the check reads the lane the command names and no other lane", async () => {
  await withLanes((root, one, two) => {
    edit(one);
    assert.equal(bash(root, `git -C ${two} add -A && git -C ${two} commit -m x`).decision, "allow");
    assertDenied(bash(root, `git -C ${one} add -A && git -C ${one} commit -m x`), "first lane");
    assertDenied(bash(one, "git commit -am x"), "no path word checks the cwd checkout");
  });
});

test("a dirty merge wrapper in the main checkout does not deny a nested lane commit", async () => {
  await withLanes((root, wt) => {
    edit(root);
    assert.equal(bash(root, `git -C ${wt} commit -am x`).decision, "allow");
    assertDenied(bash(root, "git commit -am x"), "main checkout cwd");
  });
});

test("a lane commit is denied from a cwd in no repository", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const outside = path.dirname(root);
    assertDenied(bash(outside, `git -C ${wt} commit -am x`), "no repository");
    assert.equal(bash(outside, "git commit -am x").decision, "allow", "no path word and no repository");
  });
});

test("a lane commit is denied from a cwd in another repository", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const other = path.join(path.dirname(root), "other");
    git(path.dirname(root), "init", "-q", other);
    assertDenied(bash(other, `git -C ${wt} commit -am x`), "another repository");
  });
});

test("a clean merge wrapper does not deny a lane commit", async () => {
  await withLanes((root, wt) => {
    edit(wt, "other.txt");
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`).decision, "allow");
  });
});

test("the operator's commit of the merge wrapper clears the deny", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const command = `git -C ${wt} commit -am x`;
    assertDenied(bash(root, command), "dirty");
    git(wt, "commit", "-qm", "operator", "--", WRAPPER);
    assert.equal(bash(root, command).decision, "allow");
  });
});

// A stub `git` first on PATH: it logs each call and fails the named subcommand.
function stubGit(root, failing) {
  const bin = path.join(root, "tmp", "bin");
  const log = path.join(bin, "calls.log");
  fs.mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\ncase " $* " in *" ${failing} "*) echo "stub failure" >&2; exit 1;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  return { extraEnv: { PATH: `${bin}${path.delimiter}${process.env.PATH}` }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "") };
}

test("the main session is allowed and runs no git status for the check", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const stub = stubGit(root, "never");
    assert.equal(bash(root, `git -C ${wt} add -A && git -C ${wt} commit -m x`, null, stub.extraEnv).decision, "allow");
    assert.ok(!stub.calls().includes("status"), stub.calls());
  });
});

test("a failing git status fails closed", async () => {
  await withLanes((root, wt) => {
    const result = bash(root, `git -C ${wt} commit -m x`, "developer", stubGit(root, "status").extraEnv);
    assertDenied(result, "status failure");
    assert.ok(result.reason.includes("stub failure"), result.reason);
  });
});

test("a failing git worktree list fails closed", async () => {
  await withLanes((root, wt) => {
    const result = bash(root, `git -C ${wt} commit -m x`, "developer", stubGit(root, "worktree list").extraEnv);
    assertDenied(result, "worktree list failure");
    assert.ok(result.reason.includes("git worktree list failed"), result.reason);
  });
});

test("an absolute path in another repository does not stop the cwd checkout check", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const other = path.join(path.dirname(root), "other");
    git(path.dirname(root), "init", "-q", other);
    assertDenied(bash(wt, `${other}/bin/git commit -am x`), "git binary inside another repository");
  });
});

test("a bare repository the command names is not checked", async () => {
  await withLanes((root, wt) => {
    const bare = path.join(path.dirname(root), "bare.git");
    git(path.dirname(root), "init", "-q", "--bare", bare);
    assert.equal(bash(root, `git -C ${wt} commit -m x && git -C ${wt} push ${bare} one`).decision, "allow");
  });
});

test("a path word that cannot be read is unmapped and does not fail the hook", async () => {
  await withLanes((root, wt) => {
    const command = `git -C ${wt} commit -m x && echo /${"a".repeat(300)}`;
    assert.equal(bash(root, command).decision, "allow");
    edit(wt);
    assertDenied(bash(root, command), "the other word still names the lane");
  });
});

test("a lane nested inside an outer repository is found from the outer cwd", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    const outer = path.dirname(root);
    git(outer, "init", "-q");
    assertDenied(bash(outer, `git -C ${wt} commit -am x`), "outer repository cwd");
  });
});

test("an absolute path in another root does not stop the check of a dirty lane cwd", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    assertDenied(bash(wt, `git commit -a -F ${root}/tmp/msg.txt`), "message file in the main checkout");
    assertDenied(bash(wt, `git add . && git commit -m x --template=${root}/.gitignore`), "template in the main checkout");
  });
});

test("a relative lane path from the main checkout cwd is checked", async () => {
  await withLanes((root, wt) => {
    edit(wt);
    assertDenied(bash(root, "cd tmp/worktrees/one && git add . && git commit -m x"), "cd");
    assertDenied(bash(root, "git -C tmp/worktrees/one commit -am x"), "git -C");
    assert.equal(bash(root, "git -C tmp/worktrees/two commit -am x").decision, "allow", "clean lane");
  });
});

test("a relative file path does not add a dirty main checkout to a nested lane commit", async () => {
  await withLanes((root, wt) => {
    edit(root);
    assert.equal(bash(root, `git -C ${wt} add scripts/github && git -C ${wt} commit -m x`).decision, "allow");
  });
});

test("a timed out git worktree list from a named path fails closed", async () => {
  await withLanes((root, wt) => {
    const stub = stubGit(root, "never");
    const bin = path.join(root, "tmp", "bin", "git");
    fs.writeFileSync(bin, fs.readFileSync(bin, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\ncase "$*" in *"-C ${wt} worktree list"*) exec sleep 10;; esac\n`));
    const result = bash(path.dirname(root), `git -C ${wt} commit -m x`, "developer", stub.extraEnv);
    assertDenied(result, "timeout");
    assert.ok(result.reason.includes("git worktree list failed"), result.reason);
  });
}, 30000);

test("a named path in no repository adds no root", async () => {
  await withLanes((root) => {
    const outside = path.dirname(root);
    assert.equal(bash(outside, `git -C ${outside}/not-a-repo commit -m x`).decision, "allow");
  });
});
