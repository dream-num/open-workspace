#!/usr/bin/env bash
# A failed lookup returns control to normal verification. Only the ready-main workflow has this run title.
set -euo pipefail
number=$1 head=$2 base=$3
[[ "$number" =~ ^[0-9]+$ && "$head" =~ ^[0-9a-f]{40}$ && "$base" =~ ^[0-9a-f]{40}$ ]] || exit 1
parents=$(git show -s --format=%P "$GITHUB_SHA")
if [[ "$parents" != "$base $head" ]]; then
  # Only the push caller matches the exact merged PR through GitHub. Edits still need the two-parent test merge.
  [[ "$GITHUB_EVENT_NAME" = push && "$GITHUB_REF" = refs/heads/main && "$parents" =~ ^[0-9a-f]{40}$ ]] || exit 1
  if ! git cat-file -e "$head^{commit}" 2>/dev/null; then
    git fetch --no-tags origin "refs/pull/$number/head"
    [[ "$(git rev-parse FETCH_HEAD)" = "$head" ]] || exit 1
  fi
  if [[ "$parents" != "$base" ]]; then
    # A rebase rewrites commit IDs. Require every intermediate tree, in order, from the same pre-push base.
    git merge-base --is-ancestor "$base" "$GITHUB_SHA" || exit 1
    merges=$(git rev-list --max-count=1 --merges "$base..$GITHUB_SHA")
    [[ -z "$merges" ]] || exit 1
    original=$(git log --format=%T "$base..$head")
    rebased=$(git log --format=%T "$base..$GITHUB_SHA")
    [[ -n "$original" && "$rebased" = "$original" ]] || exit 1
  fi
fi
git merge-base --is-ancestor "$base" "$head" || exit 1
[[ "$(git rev-parse "$GITHUB_SHA^{tree}")" = "$(git rev-parse "$head^{tree}")" ]] || exit 1

candidate=$(gh api --paginate --slurp "repos/$REPO/actions/workflows/ci.yml/runs?head_sha=$head&event=pull_request&per_page=100" |
  jq -er --argjson number "$number" --arg head "$head" --arg base "$base" '
    [.[] | .workflow_runs[] | select(.path == ".github/workflows/ci.yml" and .event == "pull_request" and .head_sha == $head and
      .display_title == "Verify main PR #\($number) on \($base)")] |
    select(length > 0 and all(.[]; (.run_number | type) == "number")) |
    max_by(.run_number) | select(.status == "completed" and .conclusion == "success") |
    [.id, .run_attempt] | @tsv')
read -r run attempt <<< "$candidate"
[[ "$run" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ ]] || exit 1
gh api "repos/$REPO/actions/runs/$run/attempts/$attempt/jobs?per_page=100" |
  jq -e --arg head "$head" --argjson run "$run" --argjson attempt "$attempt" '
    .jobs as $jobs | .total_count == ($jobs | length) and all("changes", "docs", "check", "e2e", "image";
      . as $name | [$jobs[] | select(.name == $name)] |
      length == 1 and (.[0] | .run_id == $run and .run_attempt == $attempt and
        .head_sha == $head and .status == "completed" and .conclusion == "success"))' > /dev/null
