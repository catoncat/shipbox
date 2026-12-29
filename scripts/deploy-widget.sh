#!/usr/bin/env bash
# Put the built widget on a server that runs the inbox. The inbox reads it from disk on every request,
# so nothing restarts. The replaced file stays next to it as widget.iife.js.previous.
set -euo pipefail

: "${HOST:?Usage: HOST=user@your-server [APP_DIR=/opt/shipbox-inbox] $0}"

WIDGET="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/dashboards/web/widget.js"
LIVE="${APP_DIR:-/opt/shipbox-inbox}/current/packages/widget/dist/widget.iife.js"
SUM="$(shasum -a 256 "${WIDGET}" | cut -d' ' -f1)"

# A dropped connection ends the upload early, so the checksum decides whether the new file goes live.
ssh -o BatchMode=yes -o ConnectTimeout=15 "${HOST}" "set -e
  cat > '${LIVE}.next'
  echo '${SUM}  ${LIVE}.next' | sha256sum -c --quiet -
  if cmp -s '${LIVE}.next' '${LIVE}'; then rm '${LIVE}.next'; echo '[deploy] the inbox already has this widget'; exit; fi
  cp -p '${LIVE}' '${LIVE}.previous'
  chmod 644 '${LIVE}.next'
  mv '${LIVE}.next' '${LIVE}'
  echo '[deploy] the inbox now serves the new widget'" < "${WIDGET}"
