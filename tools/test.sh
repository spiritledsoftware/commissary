#!/bin/sh
# `pnpm run test`: every package's `test` script through Vite Task (`vp run`), with a concurrency budget
# (docs/DEVELOPMENT.md, "Tests"). The root is left out (its own `test` script is this one). The packages are
# source-only, so their tests need nothing of each other's and run in any order (`--parallel`).
# Only COMMISSARY_TEST_PACKAGES packages (default 2) test at once so a run does not thrash 10 packages × (cores - 1)
# workerd processes at once; locally each package's Vitest also caps workers to cores / packages
# (tools/vitest/test-workers.ts), while CI keeps Vitest's default workers so each runner saturates all 4 vCPUs.
# For CI's 3-way sharding (`--shard=1/3`, `--shard=2/3`, `--shard=3/3` as the sole argument), hybrid sharding splits
# the 3 heaviest workerd packages (`apps/app`, `packages/models`, `apps/api`) across all 3 shards with `--shard=N/3`,
# then partitions the remaining packages across shards 1–3 so the other 4 workerd packages each boot once instead of 3
# times; any new workspace package under apps/* or packages/* automatically lands in shard 3.
# Usage: pnpm run test [<vitest arguments>]
set -eu
cd "$(dirname "$0")/.."

if [ -n "${CI:-}" ]; then
  packages="${COMMISSARY_TEST_PACKAGES:-3}"
else
  COMMISSARY_TEST_PACKAGES="${COMMISSARY_TEST_PACKAGES:-2}"
  export COMMISSARY_TEST_PACKAGES
  packages="$COMMISSARY_TEST_PACKAGES"
fi

if [ "$#" -eq 1 ]; then
  case "$1" in
  --shard=1/3 | --shard=2/3 | --shard=3/3)
    shard="${1#--shard=}"
    shard="${shard%/3}"
    # Shard the 3 heaviest workerd packages across all 3 runners first.
    pnpm exec vp run --filter ./apps/app --filter ./packages/models --filter ./apps/api \
      --parallel --concurrency-limit "$packages" test "$1"

    # Run the remaining packages partitioned by shard (1 boot per workerd package).
    set --
    for dir in apps/* packages/*; do
      [ -f "$dir/package.json" ] || continue
      case "$dir" in
      apps/app | packages/models | apps/api)
        continue
        ;;
      packages/state | packages/billing | packages/core | packages/json | packages/auth)
        owner=1
        ;;
      packages/tools)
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
