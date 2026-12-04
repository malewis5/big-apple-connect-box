#!/bin/sh
# Downloads the Go toolchain pinned in apps/box/go.mod into .tools/ inside the
# repository so Vercel CI tasks (which only receive files inside the repo
# directory) can run Go lint, test and build tasks.
set -eu

root=$(pwd)
go_version=$(awk '$1 == "go" { print $2; exit }' "$root/apps/box/go.mod")
if [ -z "$go_version" ]; then
  echo "could not read Go version from apps/box/go.mod" >&2
  exit 1
fi

go_dir="$root/.tools/go"
mod_dir="$root/.tools/gomodcache"
mkdir -p "$root/.tools" "$mod_dir"

want="go version go${go_version} "
if [ ! -x "$go_dir/bin/go" ] || ! "$go_dir/bin/go" version | grep -Fq "$want"; then
  rm -rf "$go_dir"
  curl -fsSL "https://go.dev/dl/go${go_version}.linux-amd64.tar.gz" | tar -xz -C "$root/.tools"
fi

# Warm the Go module cache inside the repo snapshot so parallel tasks don't
# re-download dependencies.
for mod in apps/box packages/fleet-protocol; do
  (cd "$root/$mod" && GOMODCACHE="$mod_dir" GOCACHE="${GOCACHE:-/tmp/go-build}" "$go_dir/bin/go" mod download)
done
