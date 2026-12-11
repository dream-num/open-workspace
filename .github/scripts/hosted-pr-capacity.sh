#!/usr/bin/env bash
# Only widen a PR when the repository has spare runners. A retry can leave a whole run active for one job.
set -euo pipefail
runs="repos/$GITHUB_REPOSITORY/actions/runs"
gh api "$runs?status=queued&per_page=1&exclude_pull_requests=true" | jq -e '.total_count == 0' >/dev/null

# We have seen 40 simultaneous hosted jobs. Allow 32 shards, four supporting jobs and at most four other jobs.
# Limit the number of lookups and fall back to the normal matrix on incomplete results.
others=$(gh api "$runs?status=in_progress&per_page=5&exclude_pull_requests=true" |
  jq -er --argjson current "$GITHUB_RUN_ID" '
    select(.total_count == (.workflow_runs | length) and any(.workflow_runs[]; .id == $current)) |
    [.workflow_runs[].id | select(. != $current)] | join(" ")')
remaining=4
for run in $others; do
  [[ "$run" =~ ^[0-9]+$ ]] || exit 1
  # A run still deciding what to schedule or building the browser suite is about to fan out.
  active=$(gh api "$runs/$run/jobs?per_page=100" | jq -er '
    select(.total_count == (.jobs | length) and .total_count > 0) |
    [.jobs[] | select(.status != "completed")] |
    select(all(.[]; .status == "in_progress" and (.name | test("changes$|^e2e-build") | not))) | length')
  remaining=$((remaining - active))
  (( remaining >= 0 )) || exit 1
done
