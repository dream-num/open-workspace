#!/usr/bin/env bash
# Start a throwaway S3 gateway on the Actions runner for the storage tests. The runner ends it with the job.
set -euo pipefail

work=$(mktemp -d)
# The release is kept between jobs on a machine that keeps its tool cache (the project's own runners), checked by its
# digest each time, so that a flaky download does not fail a job that has it already.
cache="${RUNNER_TOOL_CACHE:-$work}/seaweedfs-4.54"
mkdir -p "$cache"
verify() { echo "e7424a82eee327809bfa449fda4924c9a0f42f6669a01288eebb1b79674c8196  $cache/weed.tar.gz" | sha256sum -c - >/dev/null 2>&1; }
if ! verify; then
  curl --fail --silent --show-error --location --retry 5 --retry-all-errors \
    https://github.com/seaweedfs/seaweedfs/releases/download/4.54/linux_amd64.tar.gz -o "$cache/weed.tar.gz"
  verify || { echo "The SeaweedFS release does not have the expected digest." >&2; rm -f "$cache/weed.tar.gz"; exit 1; }
fi
tar -xzf "$cache/weed.tar.gz" -C "$work" weed
mkdir "$work/data"
export AWS_ACCESS_KEY_ID=workspace AWS_SECRET_ACCESS_KEY=workspace-test-only AWS_DEFAULT_REGION=us-east-1
"$work/weed" mini -dir="$work/data" -ip=127.0.0.1 -ip.bind=127.0.0.1 -admin.ui=false -webdav=false \
  -bucket=workspace-contract,workspace-e2e,workspace-e2e-accounts >"$work/gateway.log" 2>&1 &
gateway=$!
# Asked with the S3 client the workspace installs, so that the machine needs no AWS command line (the project's own
# runners have none); it is run from the repository, after `pnpm install`.
buckets_ready() {
  node --input-type=module -e '
    import { S3Client, HeadBucketCommand } from "@aws-sdk/client-s3";
    const s3 = new S3Client({ endpoint: "http://127.0.0.1:8333", region: "us-east-1", forcePathStyle: true });
    for (const bucket of ["workspace-contract", "workspace-e2e", "workspace-e2e-accounts"]) await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  ' 2>/dev/null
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
