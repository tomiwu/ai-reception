#!/usr/bin/env bash
# Install Rust when cargo is missing (Sandcastle image lag, local dev).
# GitHub Actions Rust jobs use dtolnay/rust-toolchain instead.
set -euo pipefail

if [ -n "${GITHUB_ACTIONS:-}" ]; then
  exit 0
fi

export RUSTUP_HOME="${RUSTUP_HOME:-${HOME}/.rustup}"
export CARGO_HOME="${CARGO_HOME:-${HOME}/.cargo}"

if ! command -v cargo >/dev/null 2>&1 && [ -f rust-toolchain.toml ]; then
  if [ ! -x "${CARGO_HOME}/bin/cargo" ]; then
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --default-toolchain stable --profile minimal
  fi

  # shellcheck disable=SC1091
  source "${CARGO_HOME}/env"

  channel="$(sed -n 's/^channel = "\(.*\)"/\1/p' rust-toolchain.toml | head -n1)"
  if [ -n "${channel}" ]; then
    rustup toolchain install "${channel}"
    rustup default "${channel}"
  fi

  while IFS= read -r component; do
    [ -z "${component}" ] && continue
    rustup component add "${component}" >/dev/null
  done < <(sed -n 's/^components = \[\(.*\)\]$/\1/p' rust-toolchain.toml \
    | tr -d '"' | tr ',' '\n' | sed 's/^ *//;s/ *$//')

  while IFS= read -r target; do
    [ -z "${target}" ] && continue
    rustup target add "${target}" >/dev/null
  done < <(sed -n 's/^targets = \[\(.*\)\]$/\1/p' rust-toolchain.toml \
    | tr -d '"' | tr ',' '\n' | sed 's/^ *//;s/ *$//')
fi

# Sandcastle PATH has ~/.local/bin but not ~/.cargo/bin (Containerfile lags the image).
link_cargo_tools_to_local_bin() {
  local cargo_bin="${CARGO_HOME}/bin"
  if [ ! -x "${cargo_bin}/cargo" ]; then
    return 0
  fi
  if [ -x "${HOME}/.local/bin/cargo" ]; then
    return 0
  fi
  mkdir -p "${HOME}/.local/bin"
  local tool
  for tool in "${cargo_bin}"/*; do
    [ -e "${tool}" ] || continue
    ln -sf "${tool}" "${HOME}/.local/bin/$(basename "${tool}")"
  done
}

link_cargo_tools_to_local_bin
bash "$(dirname "$0")/ensure-rust-host-cc.sh"