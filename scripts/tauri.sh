#!/usr/bin/env bash
set -euo pipefail

# Remap paths in dependencies too. Cargo's encoded form preserves spaces in paths.
if [[ "${1:-}" == build ]]; then
  sep=$'\x1f'
  if [[ -z "${CARGO_ENCODED_RUSTFLAGS+x}" ]]; then
    flags="${RUSTFLAGS:-}"
    CARGO_ENCODED_RUSTFLAGS="${flags// /$sep}"
  fi
  for mapping in "$HOME=/home/builder" "${CARGO_HOME:-$HOME/.cargo}=/cargo" \
                 "${RUSTUP_HOME:-$HOME/.rustup}=/rustup" "$PWD=/src/helm"; do
    CARGO_ENCODED_RUSTFLAGS+="${CARGO_ENCODED_RUSTFLAGS:+$sep}--remap-path-prefix=$mapping"
  done
  export CARGO_ENCODED_RUSTFLAGS
fi

exec tauri "$@"
