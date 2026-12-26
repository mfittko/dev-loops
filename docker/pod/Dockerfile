# The dev-loops pod image: Claude Code Remote Control servers on one long-running pod.
# The image holds no Claude Code and no login. See README.md in this folder.
# Node.js 24.24.0
ARG NODE_IMAGE=node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

# Download stage: runs on the build platform, so that an unknown target architecture reaches the check.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS download

ARG TARGETARCH
ARG GH_VERSION=2.108.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
  case "${TARGETARCH}" in \
    amd64) gh_sha256=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;; \
    arm64) gh_sha256=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;; \
    *) echo "Unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  gh="gh_${GH_VERSION}_linux_${TARGETARCH}"; \
  curl -fsSL --retry 3 -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/${gh}.tar.gz"; \
  echo "${gh_sha256}  /tmp/gh.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/gh.tar.gz -C /usr/local/bin --no-same-owner --strip-components=2 "${gh}/bin/gh"

# Runtime stage. All tools are outside of /home/node, because the volume hides that folder.
FROM ${NODE_IMAGE}

# Matches the packageManager value of dev-loops.
ARG BUN_VERSION=1.4.1
ARG PNPM_VERSION=12.31.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    lsof \
    procps \
    tini \
    unzip \
    zip \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g --no-audit --no-fund "bun@${BUN_VERSION}" "pnpm@${PNPM_VERSION}" \
  && npm cache clean --force

COPY --from=download /usr/local/bin/gh /usr/local/bin/gh
COPY package.json package-lock.json /opt/claude-code/
COPY --chmod=0755 start.sh /usr/local/bin/start.sh

ENV PATH="/home/node/.claude-code/node_modules/.bin:${PATH}" \
  DISABLE_AUTOUPDATER=1 \
  npm_config_cache=/tmp/npm-cache

USER 1000:1000
WORKDIR /home/node

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/usr/local/bin/start.sh"]
