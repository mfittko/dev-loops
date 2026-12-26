#!/usr/bin/env bash
# Builds the pod image and tests it with stub `npm`, `claude` and `sleep` programs.
# Set DOCKER_DEFAULT_PLATFORM to test another platform than the one of the Docker host.
# Set KEEP_IMAGE to a tag that keeps the image after a passed test, for example for a scan.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

prefix="pod-image-test-$$"
image="${prefix}:local"
stubs="$(mktemp -d)"

cleanup() {
  docker ps -aq --filter "name=${prefix}-" | xargs -r docker rm -f > /dev/null 2>&1 || true
  docker volume ls -q --filter "name=${prefix}-" |xargs -r docker volume rm > /dev/null 2>&1 || true
  docker rmi "${prefix}:next" "${prefix}:stubs" "${image}" > /dev/null 2>&1 || true
  command rm -rf "${stubs}"
}
trap cleanup EXIT

die() {
  echo "Error: $*" >&2
  docker ps -a --filter "name=${prefix}-" --format '{{.Names}}' | while read -r c; do
    echo "--- log of ${c}" >&2
    docker logs "${c}" >&2 2>&1 || true
  done
  exit 1
}

ok() { echo "  ok: $*"; }

pin() {
  local value
  value="$(sed -n "s/^ARG $1=//p" Dockerfile)"
  [[ -n "${value}" ]] || die "Dockerfile has no ARG $1"
  printf '%s' "${value}"
}

claude_version="$(sed -n 's/.*"@anthropic-ai\/claude-code": "\([^"]*\)".*/\1/p' package.json)"
[[ -n "${claude_version}" ]] || die "package.json pins no Claude Code version"

cat > "${stubs}/npm" << 'EOF'
#!/bin/bash
# Stands in for `npm ci`: records the call and installs the claude stub. STUB_NPM selects a fault.
echo "npm $*" >> "$HOME/npm.log"
case "${STUB_NPM:-ok}:$(wc -l < "$HOME/npm.log" | tr -d ' ')" in
  fail-once:1) exit 1 ;;
  no-program-once:1) exit 0 ;;
  hang:*) mkdir -p node_modules/.bin; echo partial > node_modules/.bin/claude; exec /bin/sleep 600 ;;
esac
rm -rf node_modules
mkdir -p node_modules/.bin
cp /stubs/claude node_modules/.bin/claude
sed -n 's/.*"@anthropic-ai\/claude-code": "\([^"]*\)".*/\1/p' package.json > node_modules/version
EOF
cat > "${stubs}/claude" << 'EOF'
#!/bin/bash
if [[ "$1" == --version ]]; then
  if [[ "${STUB_NPM}" == block-version && ! -e "$HOME/blocked" ]]; then
    touch "$HOME/blocked"
    exec /bin/sleep 600
  fi
  # This stub is on PATH before the install, so it fails as a missing program does.
  [[ -e "$HOME/.claude-code/node_modules/version" ]] || { echo "claude: command not found" >&2; exit 127; }
  echo "$(cat "$HOME/.claude-code/node_modules/version") (Claude Code)"
  exit 0
fi
name="${PWD##*/}"
echo "start ${name} $*" >> "$HOME/server.log"
[[ "${name}" != bad ]] || exit 7
# Writes the file one second after the signal, so a container that does not wait loses it.
trap '/bin/sleep 1; echo complete > "$HOME/end-${name}"; exit 0' TERM
/bin/sleep 600 &
wait
EOF
# Records the delay of start.sh and shortens it.
cat > "${stubs}/sleep" << 'EOF'
#!/bin/bash
if [[ "$1" == 30 ]]; then
  echo "$1" >> "$HOME/sleep.log"
  exec /bin/sleep 1
fi
exec /bin/sleep "$@"
EOF
chmod 755 "${stubs}"/*

echo "==== Refused builds ===="
# expect_build_failure <expected message> <docker build option>...; reads the Dockerfile from stdin.
expect_build_failure() {
  local out expected="$1"
  shift
  if out="$(docker build --progress=plain "$@" -f - . 2>&1)"; then
    die "the build with '$*' passed, expected: ${expected}"
  fi
  [[ "${out}" == *"${expected}"* ]] || die "the build with '$*' failed without '${expected}': ${out}"
}
for arch in amd64 arm64; do
  # Replaces the pinned SHA-256 of this architecture only.
  sed -E "s/^( *${arch}\) .*gh_sha256=)[0-9a-f]{64}/\1$(printf '0%.0s' {1..64})/" Dockerfile |
    expect_build_failure "/tmp/gh.tar.gz: FAILED" --platform "linux/${arch}" --target download
  ok "${arch}: a wrong SHA-256 of gh fails the build"
done

echo "==== Image ===="
docker build -t "${image}" .
ok "built $(docker image inspect -f '{{.Os}}/{{.Architecture}}' "${image}")"
# The stubs are part of a test image, because not every Docker host shares the temp folder.
printf 'FROM %s\nCOPY --chmod=0755 . /stubs/\n' "${image}" > "${stubs}.Dockerfile"
docker build -q -t "${prefix}:stubs" -f "${stubs}.Dockerfile" "${stubs}" > /dev/null
command rm -f "${stubs}.Dockerfile"

# new_volume <name>: an empty volume that uid 1000 can write, as a cluster provides it.
new_volume() {
  docker volume create "${prefix}-$1" > /dev/null
  docker run --rm --user 0 --entrypoint chown \
    --mount "type=volume,src=${prefix}-$1,dst=/data,volume-nocopy" "${image}" 1000:1000 /data
}

# in_volume <volume> <shell script>: runs a script with the volume at /home/node.
in_volume() {
  docker run --rm --entrypoint bash \
    --mount "type=volume,src=${prefix}-$1,dst=/home/node,volume-nocopy" "${image}" -c "$2"
}

# start <container> <volume> [STUB_NPM] [image]
start() {
  docker run -d --name "${prefix}-$1" \
    --mount "type=volume,src=${prefix}-$2,dst=/home/node,volume-nocopy" \
    -e "PATH=/stubs:/home/node/.claude-code/node_modules/.bin:/usr/local/bin:/usr/bin:/bin" \
    -e "STUB_NPM=${3:-ok}" "${4:-${prefix}:stubs}" > /dev/null
}

# wait_for <description> <command>...: retries for up to 60 seconds.
wait_for() {
  local what="$1" deadline=$((SECONDS + 60))
  shift
  until "$@" > /dev/null 2>&1; do
    ((SECONDS < deadline)) || die "timeout: ${what}"
    sleep 1
  done
}

logged() { [[ "$(docker logs "${prefix}-$1" 2>&1)" == *"$2"* ]]; }
ready() { wait_for "$1: Claude Code is ready" logged "$1" "Claude Code ${claude_version} is ready"; }
running() { [[ "$(docker inspect -f '{{.State.Running}}' "${prefix}-$1")" == true ]]; }
count() { in_volume "$1" "grep -c '$2' \$HOME/$3 || true"; }
installs() { count "$1" '^npm ci ' npm.log; }
remove() { docker rm -f "${prefix}-$1" > /dev/null; }

# AC2
docker run --rm --entrypoint bash "${image}" -c '
  set -e
  [[ "$(id -u)" == 1000 ]]
  if command -v claude; then exit 1; fi
  for f in .claude .claude.json .claude-code .config/gh .gitconfig .git-credentials .npmrc repos; do
    [[ ! -e "$HOME/$f" ]] || { echo "found $f"; exit 1; }
  done
  if env | grep -E "^(GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)="; then exit 1; fi
' || die "the image holds Claude Code, a login or a token, or does not run as uid 1000"
ok "uid 1000, no claude, no login, no token"

path="$(docker image inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "${image}")"
[[ "${path}" == *"PATH=/home/node/.claude-code/node_modules/.bin:"* ]] || die "PATH lacks the Claude Code folder"
[[ "${path}" == *"DISABLE_AUTOUPDATER=1"* ]] || die "DISABLE_AUTOUPDATER is not set"
ok "PATH and DISABLE_AUTOUPDATER"

# AC3
new_volume tools
versions="$(in_volume tools 'set -e
  git --version; gh --version; echo "bun $(bun --version)"; node --version; echo "pnpm $(pnpm --version)"
  lsof -v 2>&1; unzip -v; zip -v')" || die "a tool does not run with an empty volume"
# One assignment per pin, because `set -e` ignores a failed substitution in a `for` list.
gh_version="$(pin GH_VERSION)"
bun_version="$(pin BUN_VERSION)"
pnpm_version="$(pin PNPM_VERSION)"
for expected in "gh version ${gh_version} " "bun ${bun_version}" "pnpm ${pnpm_version}"; do
  [[ "${versions}" == *"${expected}"* ]] || die "expected '${expected}' in: ${versions}"
done
ok "all tools run with an empty volume and match the pins"

# AC4, and AC6 without a folder
new_volume install
start first install
ready first
[[ "$(installs install)" == 1 ]] || die "the first start did not install once"
running first || die "without a folder the container must keep running"
remove first
start second install
ready second
[[ "$(installs install)" == 1 ]] || die "a later start installed again"
running second || die "without a folder the container must keep running"
remove second
ok "one install on two starts, and the container runs without a folder"

# AC5: another version
in_volume install 'echo 0.0.1 > $HOME/.claude-code/node_modules/version'
start older install
ready older
[[ "$(installs install)" == 2 ]] || die "an older version was not replaced"
remove older
ok "an older version is replaced"

# AC5: a crash during the install leaves a partial installation
new_volume partial
start crashing partial hang
wait_for "the install starts" in_volume partial 'test -e $HOME/.claude-code/node_modules/.bin/claude'
docker kill "${prefix}-crashing" > /dev/null
start recovered partial
ready recovered
[[ "$(installs partial)" == 2 ]] || die "the partial installation was not repaired"
remove crashing
remove recovered
ok "a crash during the install and a partial installation are repaired"

# AC5: a failed install, and an install without the program
for fault in fail-once no-program-once; do
  new_volume "${fault}"
  start "${fault}" "${fault}" "${fault}"
  ready "${fault}"
  [[ "$(installs "${fault}")" == 2 ]] || die "${fault}: expected two installs"
  [[ "$(count "${fault}" '^30$' sleep.log)" == 1 ]] || die "${fault}: the retry did not wait 30 seconds"
  logged "${fault}" "claude: command not found" || die "${fault}: the log lacks the error of claude --version"
  remove "${fault}"
  ok "${fault}: repaired after 30 seconds"
done

# checkouts <volume> <name>...: one git repository with an uncommitted file per name.
checkouts() {
  local volume="$1"
  shift
  in_volume "${volume}" "set -e
    for name in $*; do
      git init -q \$HOME/repos/\$name
      echo dirty > \$HOME/repos/\$name/uncommitted
    done"
}
status() { in_volume "$1" 'cd $HOME/repos; for d in */; do echo "$d"; git -C "$d" status --porcelain --ignored; done'; }
starts() { count "$1" "^start $2 " server.log; }
at_least() { (($(starts "$1" "$2") >= $3)); }

# AC6
new_volume servers
checkouts servers bad good
before="$(status servers)"
start servers servers
wait_for "the failing server starts again" at_least servers bad 3
wait_for "the other server starts" at_least servers good 1
[[ "$(starts servers good)" == 1 ]] || die "a failing server restarted the other one"
[[ "$(count servers '^start good remote-control --name good$' server.log)" == 1 ]] || die "wrong server arguments"
logged servers "server bad ended with exit code 7" || die "the log lacks the exit code"
(($(count servers '^30$' sleep.log) >= 2)) || die "a restart did not wait 30 seconds"
running servers || die "a failing server stopped the container"
remove servers
[[ "$(status servers)" == "${before}" ]] || die "the servers changed a checkout"
ok "one server per folder, restarts with exit codes, checkouts unchanged"

# AC7
new_volume stop
checkouts stop one two
start stop stop
wait_for "server one starts" at_least stop one 1
wait_for "server two starts" at_least stop two 1
docker stop -t 30 "${prefix}-stop" > /dev/null
[[ "$(docker inspect -f '{{.State.ExitCode}}' "${prefix}-stop")" == 0 ]] || die "the stop did not end cleanly"
in_volume stop 'grep -qx complete $HOME/end-one && grep -qx complete $HOME/end-two' ||
  die "the container ended before its servers"
[[ "$(starts stop one) $(starts stop two)" == "1 1" ]] || die "a server started again after the stop signal"
remove stop
ok "both servers end completely and do not start again"

new_volume stopinstall
start stopinstall stopinstall hang
wait_for "the install starts" in_volume stopinstall 'test -e $HOME/npm.log'
begin=${SECONDS}
docker stop -t 30 "${prefix}-stopinstall" > /dev/null
((SECONDS - begin < 20)) || die "a stop during the install took $((SECONDS - begin)) seconds"
[[ "$(docker inspect -f '{{.State.ExitCode}}' "${prefix}-stopinstall")" == 0 ]] || die "the stop during the install did not end cleanly"
[[ "$(installs stopinstall)" == 1 ]] || die "the install started again after the stop signal"
remove stopinstall
ok "a stop during the install ends the container"

new_volume stopcheck
start stopcheck stopcheck block-version
wait_for "the version check starts" in_volume stopcheck 'test -e $HOME/blocked'
docker stop -t 30 "${prefix}-stopcheck" > /dev/null
[[ "$(docker inspect -f '{{.State.ExitCode}}' "${prefix}-stopcheck")" == 0 ]] || die "the stop during the version check did not end cleanly"
in_volume stopcheck '[[ ! -e $HOME/npm.log ]]' || die "an install started after the stop signal"
remove stopcheck
ok "a stop during the version check starts no install"

# AC8
new_volume keep
checkouts keep project
start keep1 keep
wait_for "the server starts" at_least keep project 1
docker exec "${prefix}-keep1" bash -c 'set -e
  git config --global user.name "Pod Bot"
  mkdir -p $HOME/.config/gh $HOME/.claude
  echo github.com > $HOME/.config/gh/hosts.yml
  echo "{}" > $HOME/.claude/settings.json'
survived() {
  in_volume keep 'set -e
    grep -qx dirty $HOME/repos/project/uncommitted
    [[ "$(git config --global user.name)" == "Pod Bot" ]]
    grep -qx github.com $HOME/.config/gh/hosts.yml
    grep -qx "{}" $HOME/.claude/settings.json' || die "$1: data on the volume is lost"
}
docker kill "${prefix}-keep1" > /dev/null
start keep2 keep
wait_for "the server starts after a crash" at_least keep project 2
survived "after a crash"
docker restart -t 30 "${prefix}-keep2" > /dev/null
wait_for "the server starts after a restart" at_least keep project 3
survived "after a restart"
remove keep2
printf 'FROM %s\nLABEL pod.test=next\n' "${prefix}:stubs" | docker build -q -t "${prefix}:next" - > /dev/null
start keep3 keep ok "${prefix}:next"
wait_for "the server starts with a new image" at_least keep project 4
survived "with a new image"
remove keep3
[[ "$(installs keep)" == 1 ]] || die "a new image with the same version installed again"
ok "the volume survives a crash, a restart and a new image"

if [[ -n "${KEEP_IMAGE:-}" ]]; then docker tag "${image}" "${KEEP_IMAGE}"; fi
echo "==== Passed ===="
