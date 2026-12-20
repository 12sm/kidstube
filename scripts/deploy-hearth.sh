#!/usr/bin/env bash
# Deploy KidsTube from this repo (dev on ubuntu) to hearth, where it runs.
# Usage: scripts/deploy-hearth.sh [--sync-only]
#   --sync-only  copy the code and stop (no build, no restart)
set -euo pipefail

HOST="${KIDSTUBE_HOST:-hearth}"
cd "$(dirname "$0")/.."

# invidious-repo/ is not in git but invidious-db bind-mounts it, so it is copied too.
rsync -a --delete \
  --exclude data/ --exclude downloads/ --exclude .env \
  --exclude node_modules/ --exclude .git/ --exclude .worktrees/ --exclude roku-app/ \
  ./ "michael@$HOST:kidstube/"

[[ "${1:-}" == "--sync-only" ]] && { echo "Synced to $HOST (no build)."; exit 0; }

ssh "michael@$HOST" "cd ~/kidstube && docker compose up -d --build"
for _ in $(seq 1 30); do
  if ssh "michael@$HOST" "curl -fsS http://127.0.0.1:3001/health" >/dev/null 2>&1; then
    echo "KidsTube is up on $HOST."; exit 0
  fi
  sleep 5
done
echo "KidsTube did not pass its health check on $HOST." >&2
exit 1
