#!/usr/bin/env bash
# PocketDeck launcher: starts the local HTTPS + WebSocket server.
# Python source changes auto-restart the server (token stays the same, phone reconnects).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

PY="./.venv/bin/python"
if [ ! -x "$PY" ]; then
  echo "Creating virtualenv and installing dependencies…"
  python3 -m venv .venv
  ./.venv/bin/pip install -q --upgrade pip
  ./.venv/bin/pip install -q -r requirements.txt
fi

for arg in "$@"; do
  case "$arg" in
    --check|-h|--help) exec "$PY" -m pocketdeck "$@" ;;
  esac
done

STAMP="$(mktemp "${TMPDIR:-/tmp}/pocketdeck-stamp.XXXXXX")"
CHILD=""
cleanup() {
  trap - INT TERM EXIT
  if [ -n "$CHILD" ] && kill -0 "$CHILD" 2>/dev/null; then
    kill -TERM "$CHILD" 2>/dev/null || true
    wait "$CHILD" 2>/dev/null || true
  fi
  rm -f "$STAMP"
}
trap cleanup INT TERM EXIT

while true; do
  touch "$STAMP"
  "$PY" -m pocketdeck "$@" &
  CHILD=$!
  while kill -0 "$CHILD" 2>/dev/null; do
    sleep 0.4
    if find "$ROOT/pocketdeck" -type f -name '*.py' -newer "$STAMP" | grep -q .; then
      echo ""
      echo "🔄 检测到后端代码更新，自动重启（令牌不变，手机无需重新扫码）"
      kill -TERM "$CHILD" 2>/dev/null || true
      wait "$CHILD" 2>/dev/null || true
      CHILD=""
      sleep 0.2
      break
    fi
  done
  [ -z "$CHILD" ] && continue
  set +e
  wait "$CHILD"; code=$?
  set -e
  CHILD=""
  echo "[pocketdeck] 服务已退出（$code），2 秒后自动重启…"
  sleep 2
done
