#!/bin/bash
# All of ha-mockup's tests: the path guard, static checks, local mode (this Mac's Chrome, if present), the container
# end to end, then `ha-mockup mock` (one-shot containers) end to end.
#   scripts/test.sh             everything
#   scripts/test.sh --no-local  skip local mode (no Chrome on this machine)
set -eu
trap 'code=$?; [ $code -eq 0 ] && echo "ALL PASSED" || echo "FAILED (exit $code; see above)"' EXIT
cd "$(dirname "$0")/.."
bun install --frozen-lockfile >/dev/null
scripts/check-paths.sh
scripts/check-private.sh --all
bun test/static.ts
bun test/paths.ts
if [ "${1:-}" != "--no-local" ]; then bun test/local.ts; fi
bun test/docker.ts
if [ "${1:-}" != "--no-local" ]; then bun test/mock.ts; else bun test/mock.ts --no-local; fi
