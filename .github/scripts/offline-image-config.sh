#!/usr/bin/env bash
set -euo pipefail
archive=$1
tag=$2
config=$(tar -xOf "$archive" manifest.json | jq -er --arg tag "$tag" '
  [.[] | select((.RepoTags // []) | index($tag))] | select(length == 1) | .[0].Config')
tar -xOf "$archive" -- "$config" | sha256sum | cut -d ' ' -f 1
