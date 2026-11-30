#!/usr/bin/env bash
set -u
test "$1" = "$N0_STATE" || exit 1
mkdir -m 700 "$N0_STATE/tmp"
export TMPDIR="$N0_STATE/tmp"
export WORKSPACE_TEST_STALWART=1
archive="$HOME/ows-recovery.QWtwRV/private-package/stalwart-x86_64-unknown-linux-gnu.tar.gz-v1.2.0"
if test -r "$archive" && echo "ee79b1552acc3c89e4354405c7a716874826e4db7537a4b32c7b1677e08688c8  $archive" | sha256sum --check --status; then
  export WORKSPACE_TEST_STALWART_ARCHIVE="$archive"
fi
node --test --test-concurrency=1 --test-name-pattern=responsible apps/api/src/upgrade.test.ts > "$N0_STATE/proof.log" 2>&1
status=$?
echo "$status" > "$N0_STATE/director-status"
exit "$status"
