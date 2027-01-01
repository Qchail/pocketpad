#!/usr/bin/env bash
# Build dist/pocketpad.app: a self-contained macOS menu-bar app.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ ! -x .venv/bin/python ]; then
  echo "Creating virtualenv and installing dependencies…"
  python3 -m venv .venv
  ./.venv/bin/pip install -q --upgrade pip
  ./.venv/bin/pip install -q -r requirements-dev.txt
fi
if ! ./.venv/bin/python -c "import PyInstaller" >/dev/null 2>&1; then
  echo "Installing build dependencies…"
  ./.venv/bin/pip install -q -r requirements-dev.txt
fi

BUILD_DIR="$ROOT/build"
DIST_DIR="$ROOT/dist"
APP="$DIST_DIR/pocketpad.app"
HELPER="$BUILD_DIR/dockswipe_helper"
ICNS="$BUILD_DIR/pocketpad.icns"

mkdir -p "$BUILD_DIR" "$DIST_DIR"

echo "==> Compiling native Dock-swipe helper"
clang -O2 -fobjc-arc \
  -framework Foundation -framework ApplicationServices -framework CoreGraphics \
  -o "$HELPER" "$ROOT/pocketpad/dockswipe_helper.m"
chmod +x "$HELPER"

echo "==> Generating app icon"
QL_DIR="$BUILD_DIR/quicklook"
ICONSET="$BUILD_DIR/AppIcon.iconset"
rm -rf "$QL_DIR" "$ICONSET"
mkdir -p "$QL_DIR" "$ICONSET"
qlmanage -t -s 1024 -o "$QL_DIR" "$ROOT/web/icon.svg" >/dev/null 2>&1
SRC_PNG="$QL_DIR/icon.svg.png"
if [ ! -f "$SRC_PNG" ]; then
  echo "qlmanage failed to render web/icon.svg" >&2
  exit 1
fi
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$SRC_PNG" --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$SRC_PNG" --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$ICNS"

echo "==> Packaging pocketpad.app"
rm -rf "$DIST_DIR/pocketpad.app" "$BUILD_DIR/pyinstaller" "$BUILD_DIR/pocketpad.spec"
./.venv/bin/python -m PyInstaller \
  --noconfirm --clean --windowed \
  --name pocketpad \
  --icon "$ICNS" \
  --osx-bundle-identifier com.pocketpad.menubar \
  --add-data "$ROOT/web:web" \
  --add-binary "$HELPER:pocketpad" \
  --hidden-import AppKit \
  --hidden-import ApplicationServices \
  --hidden-import Foundation \
  --hidden-import Quartz \
  --hidden-import objc \
  --exclude-module tkinter \
  --distpath "$DIST_DIR" \
  --workpath "$BUILD_DIR/pyinstaller" \
  --specpath "$BUILD_DIR" \
  "$ROOT/app.py"

echo "==> Writing Info.plist"
./.venv/bin/python - "$APP" <<'PY'
import plistlib
import sys
from pathlib import Path

from pocketpad import __version__

app = Path(sys.argv[1])
plist_path = app / "Contents" / "Info.plist"
with plist_path.open("rb") as fh:
    info = plistlib.load(fh)
info.update(
    {
        "CFBundleDisplayName": "pocketpad",
        "CFBundleShortVersionString": __version__,
        "CFBundleVersion": __version__,
        "LSUIElement": True,
        "NSHighResolutionCapable": True,
        "NSLocalNetworkUsageDescription": (
            "pocketpad 在局域网内提供触控板和语音输入服务，供你的手机（iPhone / Android）连接。"
        ),
    }
)
if (app / "Contents" / "Resources" / "pocketpad.icns").exists():
    info["CFBundleIconFile"] = "pocketpad.icns"
with plist_path.open("wb") as fh:
    plistlib.dump(info, fh)
PY

echo "==> Signing"
if [ -n "${CODESIGN_IDENTITY:-}" ]; then
  codesign --force --deep --options runtime --sign "$CODESIGN_IDENTITY" "$APP"
else
  codesign --force --deep --sign - "$APP"
fi
codesign --verify --deep --strict --verbose=2 "$APP"

echo ""
echo "Built: $APP"
echo "启动: open \"$APP\""
echo "提示: 首次使用到 系统设置 → 隐私与安全性 → 辅助功能 勾选 pocketpad，然后重新启动。"
