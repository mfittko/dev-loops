# 4416. Publish a public pod image without Claude Code when its files change on main

## Status

Accepted — 2026-12-26 ([issue 4416](https://github.com/mfittko/dev-loops/issues/4416))

## Context

The operator wants to run dev-loops with Claude Code on one long-running pod and to start sessions in the Claude app. The license of Claude Code gives no explicit right to publish a public image that contains it. Source: [issue 4416](https://github.com/mfittko/dev-loops/issues/4416) and the findings of the spike in [issue 4414](https://github.com/mfittko/dev-loops/issues/4414). The operator decided on 2026-12-26.

## Decision

- We publish `ghcr.io/mfittko/dev-loops-pod` as a public image without Claude Code and without any login. The pod installs the pinned Claude Code version on its volume at the first start. Rejected: Claude Code inside a public image (no license text that we found clearly allows it), and a private image (the operator wants a public one).
- The workflow `.github/workflows/pod-image.yml` publishes both architectures on a push to `main` that changes `docker/pod/**` or the workflow. The image does not follow the release tag of [ADR 0032](0032-tag-driven-release-prerelease-channels.md). Rejected: publishing with each release, because the image changes only when its own pins or scripts change.
- `docker/pod/package-lock.json` pins Claude Code for the pod only. The repository itself stays on Bun as [ADR 0062](0062-bun-development-toolchain.md) states.

## Consequences

- A push to `main` that changes these files publishes without a further operator step. The image test and the scan run first. Scan findings do not stop the publication; the job summary shows their number.
- The publish job builds the image again. The published image is therefore not byte-identical to the tested image. The job builds arm64 with QEMU emulation, no job tests or scans this second build, and it can contain newer apt packages than the tested image.
- The first start of a new pod needs access to the npm registry.
- Pins are updated by hand until a follow-up adds a regular update.
