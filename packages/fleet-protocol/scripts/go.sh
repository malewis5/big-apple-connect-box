#!/bin/sh
# Runs Go using the repo-local toolchain installed during Vercel CI
# bootstrapping when present, falling back to the system Go otherwise.
set -eu

repo_root=$(cd ../.. && pwd)
if [ -x "$repo_root/.tools/go/bin/go" ]; then
  export PATH="$repo_root/.tools/go/bin:$PATH"
  export GOMODCACHE="$repo_root/.tools/gomodcache"
  export GOCACHE="${GOCACHE:-/tmp/go-build}"
fi

exec go "$@"
