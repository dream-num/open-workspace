#!/usr/bin/env bash
# Start a throwaway S3 gateway on the GitHub Actions runner for the storage tests.
set -euo pipefail

work=$(mktemp -d)
curl --fail --silent --show-error --location --retry 3 \
  https://github.com/seaweedfs/seaweedfs/releases/download/4.54/linux_amd64.tar.gz -o "$work/weed.tar.gz"
echo "e7424a82eee327809bfa449fda4924c9a0f42f6669a01288eebb1b79674c8196  $work/weed.tar.gz" | sha256sum -c -
tar -xzf "$work/weed.tar.gz" -C "$work" weed
mkdir "$work/data"
export AWS_ACCESS_KEY_ID=workspace AWS_SECRET_ACCESS_KEY=workspace-test-only AWS_DEFAULT_REGION=us-east-1
"$work/weed" mini -dir="$work/data" -ip=127.0.0.1 -ip.bind=127.0.0.1 -admin.ui=false -webdav=false \
  -bucket=workspace-contract,workspace-e2e,workspace-e2e-accounts >"$work/gateway.log" 2>&1 &
gateway=$!
buckets_ready() {
  for bucket in workspace-contract workspace-e2e workspace-e2e-accounts; do
    aws --endpoint-url http://127.0.0.1:8333 s3api head-bucket --bucket "$bucket" 2>/dev/null || return 1
  done
}
for attempt in {1..30}; do
  if buckets_ready; then
    exit 0
  fi
  kill -0 "$gateway" 2>/dev/null || break
  sleep 1
done
cat "$work/gateway.log"
exit 1
