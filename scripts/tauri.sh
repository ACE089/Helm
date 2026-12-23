#!/usr/bin/env bash
set -euo pipefail

# Remap paths in dependencies too. Cargo's encoded form preserves spaces in paths.
if [[ "${1:-}" == build ]]; then
  sep=$'\x1f'
  if [[ -z "${CARGO_ENCODED_RUSTFLAGS+x}" ]]; then
    flags="${RUSTFLAGS:-}"
    CARGO_ENCODED_RUSTFLAGS="${flags// /$sep}"
  fi
  mappings=(
    "$HOME=/home/builder"
  )
  if [[ -n "${TMPDIR:-}" ]]; then
    tmp_dir="${TMPDIR%/}"
    if [[ -n "$tmp_dir" ]]; then
      mappings+=("$tmp_dir=/tmp")
      if [[ -d "$tmp_dir" ]]; then
        real_tmp="$(cd "$tmp_dir" && pwd -P)"
        if [[ "$real_tmp" != "$tmp_dir" ]]; then
          mappings+=("$real_tmp=/tmp")
        fi
      fi
    fi
  fi
  mappings+=(
    "${CARGO_HOME:-$HOME/.cargo}=/cargo"
    "${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
  )
  if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
    target_dir="${CARGO_TARGET_DIR%/}"
    if [[ -n "$target_dir" ]]; then
      mappings+=("$target_dir=/target")
      if [[ -d "$target_dir" ]]; then
        real_target="$(cd "$target_dir" && pwd -P)"
        if [[ "$real_target" != "$target_dir" ]]; then
          mappings+=("$real_target=/target")
        fi
      fi
    fi
  fi
  mappings+=("$PWD=/src/helm")
  real_pwd="$(pwd -P)"
  if [[ "$real_pwd" != "$PWD" ]]; then
    mappings+=("$real_pwd=/src/helm")
  fi
  for mapping in "${mappings[@]}"; do
    CARGO_ENCODED_RUSTFLAGS+="${CARGO_ENCODED_RUSTFLAGS:+$sep}--remap-path-prefix=$mapping"
  done
  export CARGO_ENCODED_RUSTFLAGS
fi

exec tauri "$@"
