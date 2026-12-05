#!/bin/bash
# All of ha-mockup's tests: static checks, local mode (this Mac's Chrome, if present), then the container end to end.
#   scripts/test.sh             everything
#   scripts/test.sh --no-local  skip local mode (no Chrome on this machine)
set -eu
cd "$(dirname "$0")/.."
bun install --frozen-lockfile >/dev/null
bun test/static.ts
if [ "${1:-}" != "--no-local" ]; then bun test/local.ts; fi
bun test/docker.ts
