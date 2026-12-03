#!/usr/bin/env bash
# Start the Sandcastle loop of ai-reception one time. Safe to call many times at the same moment.
# Fixed paths (the loop-health routine reads them):
#   pid    /tmp/ai-reception-loop.pid
#   status /tmp/ai-reception-loop.status.json (lastOutputAt)
#   log    /workspace/ai-reception-loop.log (appended)
set -euo pipefail
NAME=ai-reception
DIR="$(cd "$(dirname "$0")/.." && pwd)"
exec 9>"/tmp/${NAME}-loop.lock"
flock -n 9 || { echo "locked: another start is in progress"; exit 0; }
PIDFILE="/tmp/${NAME}-loop.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "running: pid $(cat "$PIDFILE")"; exit 0
fi
if pgrep -f "${DIR}/.sandcastle/node_modules/.bin/tsx .sandcastle/main.mts" >/dev/null; then
  echo "running: a loop process exists without a pid file"; exit 0
fi
cd "$DIR"
# shellcheck disable=SC1091
source scripts/podman-env.sh
command -v podman >/dev/null || { echo "podman is missing. See the project-blueprint skill" >&2; exit 1; }
# After a box restart the image store can miss layers. Then a short run fails. Remove the loop
# image and its base image (the FROM line of the Containerfile), and build again.
LOOP_IMAGE=localhost/sandcastle:ai-reception
if ! { podman image exists "$LOOP_IMAGE" &&
  podman run --rm --userns=keep-id --entrypoint sh "$LOOP_IMAGE" -c 'touch /tmp'; }; then
  echo "loop image is missing or does not run: building it again" >&2
  for image in "$LOOP_IMAGE" "$(awk '/^FROM /{print $2; exit}' .sandcastle/Containerfile)"; do
    podman rmi -f "$image" 2>/dev/null || true
  done
  bash scripts/build-image.sh
fi
# The box GH_TOKEN is invalid. Drop it, then load the project file (PAT, Claude token, webhook).
unset GH_TOKEN
[ -f .sandcastle/.env ] || { echo ".sandcastle/.env is missing" >&2; exit 1; }
set -a
# shellcheck disable=SC1091
source .sandcastle/.env
set +a
# Webhook values live outside .sandcastle/.env, because Sandcastle copies every key of
# .sandcastle/.env into the agent container. The host process reads them from here.
WEBHOOK_ENV="${WEBHOOK_ENV:-/workspace/ai-reception-secrets/loop-webhook.env}"
if [ -f "$WEBHOOK_ENV" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$WEBHOOK_ENV"
  set +a
else
  echo "warning: $WEBHOOK_ENV is missing. Loop events are not sent." >&2
fi
[ -n "${GH_TOKEN:-}" ] || { echo "GH_TOKEN is missing in .sandcastle/.env" >&2; exit 1; }
export PROJECT="${PROJECT:-ai-reception}"
export STATUS_FILE="/tmp/${NAME}-loop.status.json"
export AUTO_MERGE=0
[ -x .sandcastle/node_modules/.bin/tsx ] || (cd .sandcastle && npm install --no-audit --no-fund)
LOG="/workspace/${NAME}-loop.log"
echo "=== start $(date -Is) ===" >>"$LOG"
setsid nohup bash -c "cd '$DIR' && exec '$DIR/.sandcastle/node_modules/.bin/tsx' .sandcastle/main.mts" >>"$LOG" 2>&1 9>&- &
echo $! >"$PIDFILE"
sleep 5
echo "started: pid $(cat "$PIDFILE") log $LOG"
