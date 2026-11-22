#!/bin/bash
# union.sh FILE...: resolve each conflicted file by keeping both sides (ours first), from the index stages.
for f in "$@"; do
  tmp=$(mktemp -d)
  git show ":1:$f" > "$tmp/base" 2>/dev/null || : > "$tmp/base"
  git show ":2:$f" > "$tmp/ours"; git show ":3:$f" > "$tmp/theirs"
  git merge-file --union -p "$tmp/ours" "$tmp/base" "$tmp/theirs" > "$f" && git add "$f" && echo "union: $f"
  rm -rf "$tmp"
done
