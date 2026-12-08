#!/usr/bin/env bash
# Waits up to an hour for the release of the pushed tag (GITHUB_REF_NAME): it is created on the computer that builds
# the Mac files, after pushing the tag.
set -euo pipefail
for attempt in $(seq 60); do
  gh release view "$GITHUB_REF_NAME" >/dev/null 2>&1 && exit 0
  sleep 60
done
echo "No release for $GITHUB_REF_NAME after an hour." >&2
exit 1
