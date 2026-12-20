#!/usr/bin/env bash
# Experimental native AOT build for an already-built Linux checkout.
set -euo pipefail

cd "$(dirname "$0")/.."
if [ "$(uname -s)" != Linux ]; then
  echo 'CodeGraph AOT builds are currently validated on Linux only.' >&2
  exit 1
fi
if [ "$(bun --version)" != 1.5.0 ]; then
  echo 'Build and run the AOT program with Bun 1.5.0.' >&2
  exit 1
fi
if [ ! -f dist/bin/codegraph.js ]; then
  echo 'Run npm run build before building the AOT program.' >&2
  exit 1
fi

# Worker paths are computed at runtime, so declare each worker as an entry.
# Keep the real paths for schema, grammars, viewer assets and CLI subprocesses.
entries=(
  dist/bin/codegraph.js
  dist/extraction/parse-worker.js
  dist/extraction/store-worker.js
  dist/mcp/index-freshness-worker.js
  dist/mcp/query-worker.js
  dist/resolution/resolver-worker.js
  dist/ui-server/highlight/tokenize-worker.js
  dist/ui/shimmer-worker.js
)
args=()
kernel="codegraph-kernel/prebuilds/$(bun -p 'process.platform + "-" + process.arch')/codegraph-kernel.node"
if [ -f "$kernel" ]; then
  args+=(--asset "$kernel")
fi

mkdir -p .tmp
exec bun build --compile --aot --compile-in-place --no-compile-runtime \
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  --outfile .tmp/codegraph.aot "${args[@]}" "${entries[@]}"
