#!/usr/bin/env bash
# Start command of the pod: installs the pinned Claude Code on the volume, then
# runs one Remote Control server per folder in ~/repos.
# `tini -g` sends a stop signal to the whole process group. This script and each
# server loop only set a flag, so the container ends after the last server.
# A signal between a stop check and the start of the next child misses that child,
# and the stop time limit then ends the container.
set -u

stop=0
trap 'stop=1' TERM INT

pinned="$(node -p 'require("/opt/claude-code/package.json").dependencies["@anthropic-ai/claude-code"]')" || exit 1
install_dir="${HOME}/.claude-code"

# `npm ci` also succeeds without the program, which is an optional package.
installed() { [[ "$(claude --version < /dev/null)" == "${pinned} (Claude Code)" ]]; }

# The second check covers a stop that arrives while `installed` runs.
until ((stop)) || installed || ((stop)); do
  echo "start: installing Claude Code ${pinned}"
  mkdir -p "${install_dir}" &&
    cp /opt/claude-code/package.json /opt/claude-code/package-lock.json "${install_dir}/" &&
    (cd "${install_dir}" && npm ci --no-audit --no-fund)
  if ((stop)) || installed; then break; fi
  echo "start: the installation of Claude Code ${pinned} failed, next try in 30 seconds"
  sleep 30
done
((stop)) && exit 0
echo "start: Claude Code ${pinned} is ready"

serve() {
  local name="${1##*/}"
  # A background subshell resets the trap of its parent.
  trap 'stop=1' TERM INT
  until ((stop)); do
    (cd "$1" && exec claude remote-control --name "${name}" < /dev/null)
    echo "start: server ${name} ended with exit code $?"
    ((stop)) || sleep 30
  done
}

servers=0
for folder in "${HOME}"/repos/*/; do
  [[ -d "${folder}" ]] || continue
  serve "${folder%/}" &
  servers=$((servers + 1))
done

if ((servers == 0)); then
  echo "start: no folder in ${HOME}/repos, see the README of the image for the first sign-in"
  sleep infinity &
fi

# A trapped signal interrupts `wait`, so wait again until all children ended.
until wait; do :; done
