# dev-loops pod image

`ghcr.io/mfittko/dev-loops-pod` runs dev-loops with Claude Code on one long-running pod. You start sessions in the Claude app and need no running computer.

The image serves one operator. It is for amd64 and arm64.

## Trust boundary

All repositories of a pod share the logins: the Claude account, the GitHub token and the git identity. Code and agent sessions in one repository can read and use them. Put only trusted repositories into a pod. Give the bot account only the access that it needs. Everybody with access to your Claude account can control the sessions.

## Content

- Node.js 24, `git`, `gh`, `bun`, `pnpm`, `lsof`, `ps`, `unzip`, `zip`, `curl` and `tini`.
- The pinned `package.json` and `package-lock.json` of Claude Code in `/opt/claude-code`. The image holds no Claude Code, because its license gives no explicit right to publish it in a public image.
- The start command `/usr/local/bin/start.sh`.
- The user `node` (uid 1000) without root rights.

The image holds no C++ compiler, no browsers and no Node.js versions of single projects. Run tests that need them in the CI of the project.

## Volume

Mount one volume at `/home/node` that uid 1000 can write. It holds everything that must survive:

- the Claude Code installation (`~/.claude-code`)
- the Claude files with the dev-loops plugin
- the GitHub login and the git identity
- the checkouts in `~/repos`

A replacement of the pod keeps the volume and ends running work. Give the pod a stop time limit that lets the servers end.

## Tags

| Tag | Content |
| --- | --- |
| `latest` | the newest build of `main` |
| `sha-<short commit>` | the build of one commit |

A new image is published when `docker/pod/**` or its workflow changes on `main`. A re-run of an older workflow run moves `latest` back to the commit of that run. The tags do not follow the releases of dev-loops.

## Start

At each start, the pod installs the pinned Claude Code version on the volume if `claude --version` does not print it. A failed installation is repeated after 30 seconds. The first start needs access to the npm registry.

Then the pod runs `claude remote-control` once in each folder in `~/repos`, with the folder name as the server name. A server that ends starts again after 30 seconds. Without a folder, the pod keeps running, so that you can sign in.

## First sign-in

Open a terminal in the pod (for example `kubectl exec -it <pod> -- bash`). Wait until the container log shows `Claude Code <version> is ready`. Then do these steps in this order:

1. Run `claude` and sign in with `/login` through claude.ai. Remote Control does not work with an API key.
2. In the same session, install the dev-loops plugin: `/plugin marketplace add mfittko/dev-loops`, then `/plugin install dev-loops@dev-loops`. Leave with `/exit`.
3. Sign in to GitHub with the bot account: `gh auth login`, then `gh auth setup-git`.
4. Set the git identity: `git config --global user.name "<name>"` and `git config --global user.email "<email>"`.
5. Add your first repository.

## Add a repository

1. Clone it into `~/repos`: `gh repo clone <owner>/<name> ~/repos/<name>`.
2. Start the server there once in the terminal: `cd ~/repos/<name> && claude remote-control`.
3. Answer `y` to the trust question for the folder. The first time, also answer `y` to `Enable Remote Control?`. If it asks for the spawn mode, choose `same-dir`. Then stop the server with Ctrl+C.
4. Restart the pod. It starts one server for the new folder.

The pod never clones and never changes a checkout on its own.

The memory use of a complete dev loop is not measured yet. Measure it before you add a second repository.

## Errors

The container log (`kubectl logs <pod>`) shows the output of the installation and of each server, and the exit code of each server that ended. Two common causes of a server that ends again and again:

- An expired login. Run `claude` in a terminal and sign in with `/login`.
- A missing confirmation (`Workspace not trusted`, or a question about Remote Control). Do step 2 and 3 of "Add a repository" in that folder.

## Update a pin

| Pin | Where |
| --- | --- |
| Base image | `NODE_IMAGE` in `Dockerfile`, by digest |
| `gh` | `GH_VERSION` and both checksums in `Dockerfile`, from the `checksums.txt` of the release |
| `bun` | `BUN_VERSION` in `Dockerfile`, equal to `packageManager` of the repository |
| `pnpm` | `PNPM_VERSION` in `Dockerfile` |
| Claude Code | the version in `package.json`, then `npm install --package-lock-only` in this folder |

Then run the image test. It needs Docker:

```bash
bash docker/pod/image-test.sh
```

The test uses a stub server. After the first deployment of a new version, check once that a session returns after a restart of the pod.
