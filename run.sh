#!/usr/bin/env bash
# PocketDeck launcher: starts the local HTTPS + WebSocket server.
set -euo pipefail
cd "$(dirname "$0")"

PY="./.venv/bin/python"
if [ ! -x "$PY" ]; then
  echo "Creating virtualenv and installing dependencies…"
  python3 -m venv .venv
  ./.venv/bin/pip install -q --upgrade pip
  ./.venv/bin/pip install -q -r requirements.txt
fi

exec "$PY" -m pocketdeck "$@"
