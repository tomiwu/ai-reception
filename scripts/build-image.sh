#!/usr/bin/env bash
# Build the loop image in the own podman store of this project (never in the store of another loop).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
source scripts/podman-env.sh
podman build -t localhost/sandcastle:ai-reception \
  --build-arg AGENT_UID="$(id -u)" --build-arg AGENT_GID="$(id -g)" \
  -f .sandcastle/Containerfile .sandcastle
podman run --rm --userns=keep-id --entrypoint sh localhost/sandcastle:ai-reception \
  -c 'touch /tmp/smoke && node -v && npm -v && cc --version && cargo --version && rustc --version && cargo clippy --version && rustfmt --version && rustup target list --installed | grep windows-gnu && x86_64-w64-mingw32-gcc --version | head -1 && makensis -VERSION && claude --version && agent --version && gh --version | head -1 && git --version && jq --version'
