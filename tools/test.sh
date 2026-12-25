#!/bin/sh
# `pnpm run test`: every package's `test` script through Vite Task (`vp run`), with a core-matched concurrency budget
# (docs/DEVELOPMENT.md, "Tests"). The root is left out (its own `test` script is this one). The packages are
# source-only, so their tests need nothing of each other's and run in any order (`--parallel`).
# Only COMMISSARY_TEST_PACKAGES packages (default 2) test at once, and each package's Vitest gets about the cores
# divided by that many workers (tools/vitest/test-workers.ts; COMMISSARY_TEST_WORKERS sets it outright): a run uses
# about the machine's cores instead of thrashing 10 packages × (cores - 1) workerd processes.
# For CI's 3-way sharding (`--shard=1/3`, `--shard=2/3`, `--shard=3/3` as the sole argument), workspace packages are
# partitioned across the 3 shards so every workerd package boots and transforms its module graph once instead of 3
# times; any new workspace package under apps/* or packages/* automatically lands in shard 3.
# Usage: pnpm run test [<vitest arguments>]
set -eu
cd "$(dirname "$0")/.."

COMMISSARY_TEST_PACKAGES="${COMMISSARY_TEST_PACKAGES:-2}"
export COMMISSARY_TEST_PACKAGES
packages="$COMMISSARY_TEST_PACKAGES"

if [ "$#" -eq 1 ]; then
  case "$1" in
  --shard=1/3 | --shard=2/3 | --shard=3/3)
    shard="${1#--shard=}"
    shard="${shard%/3}"
    set --
    for dir in apps/* packages/*; do
      [ -f "$dir/package.json" ] || continue
      case "$dir" in
      apps/app | packages/state | packages/core | packages/json | packages/auth)
        owner=1
        ;;
      packages/models | packages/billing | packages/translation | apps/web)
        owner=2
        ;;
      *)
        owner=3
        ;;
      esac
      if [ "$owner" = "$shard" ]; then
        set -- "$@" --filter "./$dir"
      fi
    done
    exec pnpm exec vp run "$@" --parallel --concurrency-limit "$packages" test
    ;;
  esac
fi

exec pnpm exec vp run --filter "./apps/*" --filter "./packages/*" --parallel --concurrency-limit "$packages" test "$@"
