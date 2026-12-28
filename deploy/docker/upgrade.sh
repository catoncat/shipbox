#!/bin/sh
# Usage: ./upgrade.sh 0.7.0
# Starts another version of the inbox and returns to the old one if it does not become healthy.
set -eu
cd "$(dirname "$0")"
[ $# = 1 ] || { echo 'Usage: ./upgrade.sh <version>' >&2; exit 1; }
old=$(sed -n 's/^SHIPBOX_VERSION=//p' .env)
use() { sed "s/^SHIPBOX_VERSION=.*/SHIPBOX_VERSION=$1/" .env > .env.next && cat .env.next > .env && rm .env.next; }

SHIPBOX_VERSION=$1 docker compose pull --quiet
use "$1"
if docker compose up -d --wait; then
  echo "The inbox runs version $1 (was $old)."
  exit 0
fi
docker compose logs --tail 20 inbox >&2 || true
use "$old"
docker compose up -d --wait
echo "Version $1 did not become healthy. The inbox runs $old again. The database as it was before is in /data/backups." >&2
exit 1
