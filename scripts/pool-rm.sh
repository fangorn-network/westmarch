#!/usr/bin/env bash
# Remove apps from a westmarch pool (wipes each app's Durable Object: storage, alarm, hostname, directory entry).
#
#   POOL=https://westmarch-pool-staging.<sub>.workers.dev POOL_ADMIN_TOKEN=... ./pool-rm.sh            # list apps
#   POOL=... POOL_ADMIN_TOKEN=... ./pool-rm.sh mcp-regsistry-mirror-sepolia mcp-registry-mirror-sepolia          # remove them
set -euo pipefail
: "${POOL:?set POOL to the pool Worker URL}"
: "${POOL_ADMIN_TOKEN:?set POOL_ADMIN_TOKEN}"
POOL=${POOL%/}
auth=(-H "Authorization: Bearer $POOL_ADMIN_TOKEN")

if [ $# -eq 0 ]; then
  curl -sf "${auth[@]}" "$POOL/_pool/apps" | jq -r '(.apps // .)[] | "\(.name)\t\(.records // "-") records\t\(.wallet // "-")"'
  exit
fi

for name in "$@"; do
  echo "== $name"
  curl -s "${auth[@]}" "$POOL/_pool/apps/$name" | jq '{name, records, wallet, hostname, paused, lastRun}'
  read -rp "remove $name? [y/N] " ok
  [ "$ok" = y ] || { echo "skipped"; continue; }
  curl -s -X DELETE "${auth[@]}" "$POOL/_pool/apps/$name"; echo
done
