#!/bin/bash
# Runs the heavy commands of the repository one at a time across every agent on this machine
# (2 CPUs, 8 GB): the type check, the unit tests, the production build and the end-to-end tests
# take turns in arrival order (a queue of tickets in /tmp/ow-queue), and the end-to-end tests use
# fixed ports. The type check is incremental per worktree. Run it from the root of your worktree.
# usage: heavy.sh check | unit | build | e2e [spec files or playwright args...] | verify
set -o pipefail
step="$1"
if [ "$step" = verify ]; then
  "$0" check && "$0" unit && "$0" build && "$0" e2e; rc=$?; echo "[heavy] verify finished with $rc"; exit $rc
fi
Q=/tmp/ow-queue; mkdir -p "$Q"
ticket="$Q/$(date +%s%N)-$$"; : > "$ticket"; trap 'rm -f "$ticket"' EXIT
echo "[heavy] queued $step ($(date +%T)), $(ls "$Q" | wc -l) in the queue"
while :; do
  for t in "$Q"/*; do [ -e "$t" ] || continue; kill -0 "${t##*-}" 2>/dev/null || rm -f "$t"; done
  [ "$Q/$(ls "$Q" | sort | head -1)" = "$ticket" ] && break
  sleep 3
done
exec 9>/tmp/ow-heavy.lock; flock 9
echo "[heavy] running $step ($(date +%T))"
export PATH="$PWD/node_modules/.bin:$PATH"
check() {
  local name; name=$(basename "$PWD"); mkdir -p /tmp/ow-tsc
  local cmd; cmd=$(node -p 'require("./package.json").scripts.check')
  cmd=${cmd/tsc --noEmit/tsc --noEmit --incremental --tsBuildInfoFile \/tmp\/ow-tsc\/$name-web.tsbuildinfo}
  cmd=${cmd/tsc -p tsconfig.server.json/tsc -p tsconfig.server.json --incremental --tsBuildInfoFile \/tmp\/ow-tsc\/$name-server.tsbuildinfo}
  bash -c "$cmd"
}
build() {
  node scripts/modules.mjs && \
  node --max-old-space-size=5120 node_modules/vite/bin/vite.js build && node scripts/budget.mjs && \
  node scripts/licenses.mjs --notices dist/third-party-licenses.txt && \
  node --max-old-space-size=5120 node_modules/vite/bin/vite.js build -c vite.render.config.ts
}
e2e() { pkill -f chrome-linux64 2>/dev/null; npx playwright test "$@"; local rc=$?; pkill -f chrome-linux64 2>/dev/null; return $rc; }
case "$step" in
  check) check ;;
  unit) pnpm test:unit ;;
  build) build ;;
  e2e) shift; e2e "$@" ;;
  *) echo "usage: heavy.sh check|unit|build|e2e [specs]|verify"; exit 2 ;;
esac
rc=$?; echo "[heavy] $step finished with $rc ($(date +%T))"; exit $rc
