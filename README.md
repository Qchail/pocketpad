# pocketpad

Turn your iPhone into a **full-screen MacBook-style trackpad and voice keyboard** for your Mac — so you can lean back in your chair and web-code from your phone.

握在手里的 iPhone 整块屏幕就是 Mac 触控板：单指移动/轻点/长按拖拽，双指滚动/捏合缩放/轻点右键，三指滑动切换桌面与调度中心，三指捏合打开 Launchpad、三指张开关闭 Launchpad；需要打字时点右上角「⌨ 输入」，对着 iOS 键盘听写、点「发送」直接把文字粘贴进 Mac 当前输入框并回车。无需安装 App，Safari 打开即可。

## Why this design

- **No iOS app, no signing.** The phone runs a PWA (plain HTML/JS) served by a local HTTPS + WebSocket server on the Mac. Works for 8 days? No — no expiry, no provisioning profile.
- **Voice reuses the iOS keyboard's built-in dictation** (Siri engine, 中文/English, offline-capable). The server only bridges text → clipboard → `⌘V` → optional `⏎`, never streaming audio. No Whisper, no audio upload.
- **All events batched per animation frame** so the WebSocket is never flooded.

## Features (MVP)

| Feature | Phone gesture | Mac action |
| --- | --- | --- |
| Move cursor | 1-finger drag anywhere on the full-screen pad | `CGEventCreateMouseEvent` MouseMoved |
| Left click | 1-finger tap | LeftMouseDown + Up |
| Double click | two quick taps | Left down/up with clickState 1,2 |
| Drag | double-tap, then hold and move | LeftMouseDown, MouseDragged…, LeftMouseUp on lift |
| Right click | 1-finger long press (≥380 ms) | RightMouseDown + Up |
| Scroll | 2-finger slide (vertical + horizontal, momentum) | pixel ScrollWheel (direction configurable) |
| Screen zoom | 2-finger pinch | macOS Accessibility Zoom (native `NX_ZOOM` pinch gesture, smooth/stepless) |
| Mission Control / Exposé | 3-finger swipe up / down | `Ctrl+Up` / `Ctrl+Down` |
| Switch spaces | 3-finger swipe left / right | `Ctrl+Left` / `Ctrl+Right` |
| Voice / text | type with iOS keyboard dictation, tap 发送 | `pbcopy` → `⌘V` → optional `⏎` → restore clipboard |
| Keys | 删除 / Esc / ⏎ buttons, 仅粘贴 | Backspace / Escape / Return |

Phone UI: full-screen touchpad, floating top bar for status + 「⌨ 输入」panel + settings; settings sheet for touchpad sensitivity, scroll sensitivity, scroll invert, auto-Enter after send. Screen Wake Lock keeps the page alive; the phone stays connected with auto-reconnect.

## Quick start (Mac)

Requirements: macOS, Python 3.10+ (tested on 3.15), `openssl` (or `mkcert`), and **Accessibility permission** for the terminal app you launch from. Pinch-to-zoom uses macOS system screen zoom: enable **系统设置 → 辅助功能 → 缩放 → 配合修饰键使用滚动手势缩放** (System Settings → Accessibility → Zoom → Use scroll gesture with modifier keys to zoom).

```bash
cd /Users/qchailqin/orca/projects/pocketpad
./run.sh
```

`run.sh` creates `.venv`, installs dependencies, and starts the server. It prints a terminal **QR code** for the preferred https URL (scan it with the iPhone Camera app), plus the plain URLs as a fallback:

```
  [QR code]

  [推荐·语音与PWA]  https://192.168.1.20:47800/?t=4f3a...
  [纯HTTP·仅触控/键盘] http://192.168.1.20:47801/?t=4f3a...
```

Scan the QR (or open the **https** URL in iPhone Safari, same Wi-Fi). The `?t=` token is stored in `localStorage` and stripped from the URL, so you can add to Home Screen and open it again without it.

Useful flags: `--check` (print IPs, cert mode, AX permission, token), `--regenerate-cert`, `--new-token`, `--https-port`, `--http-port`, `--no-https`, `-v`.

### macOS 菜单栏 App（可选）

```bash
./scripts/build_mac.sh          # 生成 dist/pocketpad.app
open dist/pocketpad.app
```

App 常驻菜单栏，启动时会自动弹出配对二维码窗口；菜单里可以重新显示二维码、复制访问地址/根证书地址、重新生成令牌、查看辅助功能权限和打开日志文件夹。首次使用需要在 **系统设置 → 隐私与安全性 → 辅助功能** 中勾选 **pocketpad** 并重新启动。打包版与开发版共用 `~/.config/pocketpad/` 和配对令牌。需要 Developer ID 签名时：`CODESIGN_IDENTITY="Developer ID Application: …" ./scripts/build_mac.sh`。

## Required permissions / certificates

1. **Accessibility (辅助功能)** — without it the server cannot synthesize mouse/keyboard events. It will print an AX warning; grant it to the terminal you run `run.sh` from:
   *System Settings → Privacy & Security → Accessibility →* enable Terminal / iTerm / Orca. Then restart `run.sh`. Verify with `./run.sh --check` (`accessibility: granted`).
   *(Synthetic events are also dropped while a Secure Input password field is focused.)*
2. **HTTPS trust on the phone** — recommended for the PWA and secure-only APIs. 
   - **Best:** install [mkcert](https://github.com/FiloSottile/mkcert) (`brew install mkcert`), then restart `./run.sh` (it auto-switches to mkcert and prints the CA path). On the iPhone scan the second QR in the banner (or open `http://<mac-ip>:47801/ca.mobileconfig`), allow the profile download, install it via *Settings → Downloaded Profile* (or *General → VPN & Device Management*) — it is named **pocketpad Root CA**, signed by `mkcert …` — then enable full trust in *Settings → General → About → Certificate Trust Settings* (the entry is the mkcert certificate). Fully trusted, no warnings. (`/ca.pem` is also available as a plain certificate download.) On the Mac itself, `mkcert -install` trusts the CA for desktop browsers.
   - **Without mkcert:** a self-signed cert is generated. On iPhone Safari tap *Show Details → Visit this website* once.
3. **Local Network** (iOS 14+) — allow when Safari asks.

## Using it

1. Start `./run.sh`, scan the terminal QR code with the iPhone Camera app.
2. **Touchpad:** drag a finger to move the cursor; tap to click; hold ~0.4 s then move to drag-and-drop; two-finger tap = right-click; two-finger slide = scroll.
3. **输入文字:** 点右上角「⌨ 输入」展开输入面板，点文本框弹出键盘并用 🎤 听写，点「发送」粘贴到 Mac 当前输入框。
4. **Voice:** tap the textarea → iPhone keyboard appears → tap the 🎤 dictation key → speak → tap 发送. The text is pasted into whatever Mac field is focused, then Returns (configurable). Tap 收起键盘 to bring back the touchpad. 仅粘贴 pastes without Enter; 🗑 清空 only clears the phone draft.

## Configuration

Server state lives in `~/.config/pocketpad/`: `state.json` (token), `cert.pem` / `key.pem`, `cert-meta.json`. Override the directory with `POCKETPAD_STATE_DIR` env var. Phone-side settings are per-device in `localStorage`.

## Troubleshooting

- **Cursor doesn't move / text doesn't paste:** AX permission missing — check `./run.sh --check`; grant to the exact app running Python and restart.
- **页面提示"未配对" or 401:** token mismatch after `--new-token` — reopen the printed link.
- **HTTPS page won't load on phone:** firewall blocking port 47800/47801, or phone on another VLAN/guest network. Check with `curl -k https://<mac-ip>:47800/healthz`.
- **Gyro unavailable:** watch for iOS Safari's "Motion & Orientation Access" setting; must be HTTPS via LAN IP or `.local` (not `localhost`).
- **mkcert CA not trusted:** reinstall CA profile and enable it in *Certificate Trust Settings*.
- **Text pasted into the wrong place:** pasting always goes to the currently focused Mac field; make sure the target field is focused before tapping 发送.
- **Menu bar app:** run `./scripts/build_mac.sh` and open `dist/pocketpad.app`; logs are in `~/.config/pocketpad/pocketpad.log`.

## Roadmap (not in MVP)

- Login auto-start and Developer ID notarization for the `.app` bundle.
- Configurable modifier/combo key buttons and on-site keyboard (not just phone IME dictation).
- mDNS discovery (`pocketpad.local`) and QR code in the banner for instant pairing.
- Wake the Mac / prevent sleep; multiple phones; app-specific profiles; scroll acceleration; cursor speed curve.
- Optional on-device Speech framework streaming for languages without iOS dictation.

## Research notes (why not off-the-shelf?)

Existing open-source options were surveyed (GitHub API, Nov 2026): no project combines a full-screen iPhone trackpad with MacBook-style gestures + phone-dictation-to-Mac paste. Closest: `rahatsagor/CmdPalm` (macOS 15+ Apple Silicon, browser touchpad + voice typing, AGPL-3.0, license too restrictive to copy), `diegoyleowu/VoiceBridge` (macOS voice paste+Cmd+V+Enter, MIT — needs separate voice input), `yaozixi79-netizen/air-remote` (Android/Windows). pocketpad implements the missing Mac/iPhone path.

## Project layout

```
pocketpad/
├─ pocketpad/
│  ├─ __main__.py       # CLI flags, --check
│  ├─ config.py         # ports, token, state dir
│  ├─ certs.py          # mkcert or openssl self-signed cert with LAN SANs
│  ├─ input_control.py  # Quartz mouse/keyboard synthesis, AX check
│  ├─ macos_app.py      # menu-bar app (status item, QR window, permissions)
│  ├─ paths.py          # resource paths for source and frozen app
│  └─ server.py         # aiohttp HTTPS + HTTP + WebSocket server
├─ web/
│  ├─ index.html        # phone UI (full-screen touchpad, collapsible input panel, settings)
│  ├─ style.css
│  ├─ app.js            # touch gestures, WS protocol, dictation handoff
│  ├─ manifest.webmanifest / icon.svg  # PWA "Add to Home Screen"
├─ docs/DESIGN.md       # architecture & protocol
├─ app.py               # entry point for the packaged .app
├─ scripts/build_mac.sh # PyInstaller build: helper, icon, signing
├─ run.sh               # one-command launcher
└─ requirements.txt / requirements-dev.txt
```

## License

MIT.
