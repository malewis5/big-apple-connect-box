#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: gen-bundle-component.sh <build> [output_file_or_bundle_dir]

Generates the Rugix Ctrl compatibility component file (`bac-os.toml`) with:
  id = "bac.os"
  version = "<build>"

Arguments:
  <build>                      Non-negative integer build number.
  [output_file_or_bundle_dir]  Optional destination:
                               - omitted: write TOML to stdout
                               - ends with .toml: write directly to that file
                               - otherwise: treat as BUNDLE_DIR and write
                                 <dir>/components/bac-os.toml
EOF
}

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  usage
  exit 2
fi

build="$1"
target="${2:-}"

if ! [[ "$build" =~ ^[0-9]+$ ]] || (( 10#$build < 1 )); then
  echo "error: build must be a positive integer (>= 1), got: '$build'" >&2
  exit 1
fi

render() {
  printf 'id = "bac.os"\nversion = "%s"\n' "$build"
}

if [ -z "$target" ]; then
  render
  exit 0
fi

if [[ "$target" == *.toml ]]; then
  out_file="$target"
else
  out_file="${target%/}/components/bac-os.toml"
fi

mkdir -p "$(dirname "$out_file")"
tmp_file="$(mktemp "$(dirname "$out_file")/.bac-os.toml.XXXXXX")"
trap 'rm -f "$tmp_file"' EXIT
render > "$tmp_file"
chmod 0644 "$tmp_file"
mv "$tmp_file" "$out_file"
trap - EXIT
