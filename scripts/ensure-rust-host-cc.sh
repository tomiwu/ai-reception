#!/usr/bin/env bash
# Provide cc and mingw linkers when the host has no C toolchain (Sandcastle image lag).
# GitHub Actions Ubuntu images already have gcc and install mingw in the workflow.
set -euo pipefail

if [ -n "${GITHUB_ACTIONS:-}" ]; then
  exit 0
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CACHE_ROOT="${HOME}/.cache/ai-reception"
BOOTLIN_VERSION="bleeding-edge-2024.02-1"
BOOTLIN_DIR="${CACHE_ROOT}/x86-64--glibc--${BOOTLIN_VERSION}"
BOOTLIN_URL="https://toolchains.bootlin.com/downloads/releases/toolchains/x86-64/tarballs/x86-64--glibc--${BOOTLIN_VERSION}.tar.bz2"
MUSL_MINGW_DIR="${CACHE_ROOT}/x86_64-w64-mingw32-cross"
MUSL_MINGW_URL="https://musl.cc/x86_64-w64-mingw32-cross.tgz"
NPM_BZ2_DIR="${CACHE_ROOT}/npm-bz2"

host_cc_real() {
  printf '%s/bin/x86_64-buildroot-linux-gnu-gcc.br_real\n' "${BOOTLIN_DIR}"
}

install_npm_bz2_helper() {
  if [ -d "${NPM_BZ2_DIR}/node_modules/unbzip2-stream" ]; then
    return 0
  fi
  mkdir -p "${NPM_BZ2_DIR}"
  npm install unbzip2-stream@1.4.3 --no-save --no-audit --no-fund --prefix "${NPM_BZ2_DIR}" >/dev/null
  cp "${ROOT_DIR}/scripts/extract-bz2.mjs" "${NPM_BZ2_DIR}/extract-bz2.mjs"
}

fetch_bootlin_host_cc() {
  if [ -x "$(host_cc_real)" ]; then
    return 0
  fi
  mkdir -p "${CACHE_ROOT}"
  install_npm_bz2_helper
  local archive="${CACHE_ROOT}/bootlin-${BOOTLIN_VERSION}.tar.bz2"
  local tar_out="${CACHE_ROOT}/bootlin-${BOOTLIN_VERSION}.tar"
  if [ ! -f "${archive}" ]; then
    curl --proto '=https' --tlsv1.2 -fsSL "${BOOTLIN_URL}" -o "${archive}"
  fi
  if [ ! -f "${tar_out}" ] || [ ! -s "${tar_out}" ]; then
    rm -f "${tar_out}"
    NODE_PATH="${NPM_BZ2_DIR}/node_modules" node "${NPM_BZ2_DIR}/extract-bz2.mjs" "${archive}" "${tar_out}"
  fi
  if [ ! -d "${BOOTLIN_DIR}" ]; then
    tar -xf "${tar_out}" -C "${CACHE_ROOT}"
  fi
  if [ -x "${BOOTLIN_DIR}/relocate-sdk.sh" ]; then
    bash "${BOOTLIN_DIR}/relocate-sdk.sh" "${BOOTLIN_DIR}" >/dev/null
  fi
  if [ ! -x "$(host_cc_real)" ]; then
    echo "ensure-rust-host-cc: Bootlin gcc not found after extract" >&2
    exit 1
  fi
}

ensure_host_cc() {
  mkdir -p "${HOME}/.local/bin"
  if command -v cc >/dev/null 2>&1; then
    return 0
  fi
  if [ -x /usr/bin/gcc ]; then
    ln -sf /usr/bin/gcc "${HOME}/.local/bin/cc"
    return 0
  fi
  fetch_bootlin_host_cc
  ln -sf "$(host_cc_real)" "${HOME}/.local/bin/cc"
}

link_mingw_from_dir() {
  local bin_dir="$1"
  local mingw_tool
  for mingw_tool in "${bin_dir}"/x86_64-w64-mingw32-*; do
    [ -e "${mingw_tool}" ] || continue
    ln -sf "${mingw_tool}" "${HOME}/.local/bin/$(basename "${mingw_tool}")"
  done
}

fetch_musl_mingw() {
  if [ -x "${MUSL_MINGW_DIR}/bin/x86_64-w64-mingw32-gcc" ]; then
    return 0
  fi
  mkdir -p "${CACHE_ROOT}"
  local archive="${CACHE_ROOT}/x86_64-w64-mingw32-cross.tgz"
  if [ ! -f "${archive}" ]; then
    curl --proto '=https' --tlsv1.2 -fsSL "${MUSL_MINGW_URL}" -o "${archive}"
  fi
  tar -xzf "${archive}" -C "${CACHE_ROOT}"
  if [ ! -x "${MUSL_MINGW_DIR}/bin/x86_64-w64-mingw32-gcc" ]; then
    echo "ensure-rust-host-cc: mingw gcc not found after extract" >&2
    exit 1
  fi
}

ensure_mingw_tooling() {
  mkdir -p "${HOME}/.local/bin"
  if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1 \
    && command -v x86_64-w64-mingw32-dlltool >/dev/null 2>&1; then
    return 0
  fi
  if [ -x /usr/bin/x86_64-w64-mingw32-gcc ] && [ -x /usr/bin/x86_64-w64-mingw32-dlltool ]; then
    link_mingw_from_dir /usr/bin
    return 0
  fi
  fetch_musl_mingw
  link_mingw_from_dir "${MUSL_MINGW_DIR}/bin"
}

ensure_host_cc
ensure_mingw_tooling