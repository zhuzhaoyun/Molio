#!/usr/bin/env bash
# Run 137 stalled on a single stream for over two hours. Bound each request
# and let ossutil retry transient errors within the workflow's overall budget.
# --timeout controls signed URL expiry in ossutil 1.x, not transfer I/O.
set -euo pipefail
exec ossutil cp "$@" \
  --connect-timeout=15 --read-timeout=120 --retry-times=3 \
  --endpoint="${OSS_ENDPOINT}" \
  -i "${OSS_ACCESS_KEY_ID}" -k "${OSS_ACCESS_KEY_SECRET}" -t "${OSS_SECURITY_TOKEN}"
