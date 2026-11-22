#!/bin/bash
# Runs a heavy command of the repository (type check, unit tests, build, end-to-end tests) for the
# worktree it is started in. When the owner's Mac runs the job runner (its heartbeat, the branch
# ci/runner, is younger than three minutes), the worktree's current state, committed or not, is pushed
# to a scratch branch ci/job/<worktree>-<nonce>, run there natively, and its log and exit code come back
# from ci/result/<worktree>-<nonce>. Otherwise it runs here, in a queue shared by every agent.
# usage: heavy.sh check | unit | build | e2e [spec files or playwright args...] | verify
set -o pipefail
step="$1"; shift
here=$(cd "$(dirname "$0")" && pwd)
name=$(basename "$PWD")
runner_alive() {
  git fetch -q origin +refs/heads/ci/runner:refs/ci/$name/runner 2>/dev/null || return 1
  local at; at=$(git log -1 --format=%ct refs/ci/$name/runner 2>/dev/null) || return 1
  [ $(( $(date +%s) - at )) -lt 180 ]
}
if [ -z "$OW_LOCAL" ] && runner_alive; then
  nonce="$(date +%s)-$$"
  index=$(mktemp); trap 'rm -f "$index"' EXIT
  GIT_INDEX_FILE="$index" git read-tree HEAD && GIT_INDEX_FILE="$index" git add -A && tree=$(GIT_INDEX_FILE="$index" git write-tree) || exit 1
  commit=$(printf 'job: %s %s\nworktree: %s\n' "$step" "$*" "$name" | git -c user.name=Univer -c user.email=wbfsa@qq.com commit-tree "$tree" -p HEAD) || exit 1
  git push -q origin "$commit:refs/heads/ci/job/$name-$nonce" 2>&1 | grep -v -e '^remote:' -e negotiat || true
  echo "[heavy] $step sent to the Mac runner as ci/job/$name-$nonce ($(date +%T))"
  deadline=$(( $(date +%s) + ${OW_TIMEOUT:-7200} ))
  while :; do
    if git ls-remote origin "refs/heads/ci/result/$name-$nonce" 2>/dev/null | grep -q .; then break; fi
    if [ "$(date +%s)" -gt "$deadline" ]; then echo "[heavy] no result from the runner in time"; exit 124; fi
    sleep 8
  done
  git fetch -q origin "+refs/heads/ci/result/$name-$nonce:refs/ci/$name/result-$nonce" || exit 1
  git show refs/ci/$name/result-$nonce:log.txt | tail -c 30000; echo "[heavy] whole log: git show refs/ci/$name/result-$nonce:log.txt"
  code=$(git show refs/ci/$name/result-$nonce:result.json | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).code')
  echo "[heavy] $step finished on the Mac runner with $code ($(date +%T))"
  exit "$code"
fi
exec "$here/heavy-local.sh" "$step" "$@"
