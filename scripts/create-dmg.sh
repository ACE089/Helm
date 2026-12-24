#!/usr/bin/env bash
# Build a compressed macOS DMG directly from a signed .app bundle without
# launching Finder/AppleScript or mounting an interstitial RW disk image.
# Usage: bash scripts/create-dmg.sh <path/to/App.app> <path/to/output.dmg> [volume-name]
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage: $0 <path/to/App.app> <path/to/output.dmg> [volume-name]" >&2
  exit 1
fi

app_path=$1
out_dmg=$2
vol_name=${3:-$(basename "$app_path" .app)}
app_name=$(basename "$app_path")

if [ ! -d "$app_path" ]; then
  echo "App bundle not found: $app_path" >&2
  exit 1
fi

out_dir=$(dirname "$out_dmg")
mkdir -p "$out_dir"

work_dir=$(mktemp -d)
cleanup() {
  rm -rf "$work_dir"
}
trap cleanup EXIT

stage="$work_dir/stage"
tmp_dmg="$work_dir/out.dmg"
mkdir -p "$stage"
ditto "$app_path" "$stage/$app_name"
ln -s /Applications "$stage/Applications"

max_attempts=5
attempt=1
while :; do
  rm -f "$tmp_dmg"
  if hdiutil create \
    -volname "$vol_name" \
    -srcfolder "$stage" \
    -fs HFS+ \
    -ov \
    -format UDZO \
    -imagekey zlib-level=6 \
    "$tmp_dmg"; then
    break
  fi
  if [ "$attempt" -ge "$max_attempts" ]; then
    echo "Failed to create DMG after ${max_attempts} attempts" >&2
    exit 1
  fi
  sleep_secs=$((attempt * 3))
  echo "hdiutil create failed (attempt ${attempt}/${max_attempts}); retrying in ${sleep_secs}s..." >&2
  sleep "$sleep_secs"
  attempt=$((attempt + 1))
done

hdiutil verify "$tmp_dmg"
mv -f "$tmp_dmg" "$out_dmg"
