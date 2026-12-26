# PocketDeck

Turn your iPhone into a **gyro air-mouse, touchpad and voice keyboard** for your Mac — so you can lean back in your chair and web-code from your phone.

握在手里的 iPhone 就是遥控器：移动手机移动 Mac 光标，轻点/拖拽/双指滚动像触控板，对着手机键盘听写、点「发送」直接把文字粘贴进 Mac 当前输入框并回车。无需安装 App，Safari 打开即可。

## Why this design

- **No iOS app, no signing.** The phone runs a PWA (plain HTML/JS) served by a local HTTPS + WebSocket server on the Mac. Works for 8 days? No — no expiry, no provisioning profile.
- **Voice reuses the iOS keyboard's built-in dictation** (Siri engine, 中文/English, offline-capable). The server only bridges text → clipboard → `⌘V` → optional `⏎`, never streaming audio. No Whisper, no audio upload.
- **Gyro air-mouse via `deviceMotion.rotationRate`** (angular velocity, dead-zone + low-pass + delta integration), not absolute `alpha/beta/gamma` which are noisy and gimbal-locked.
- **All events batched per animation frame** so the WebSocket is never flooded.

## Features (MVP)

| Feature | Phone gesture | Mac action |
| --- | --- | --- |
| Move cursor | 1-finger drag on touchpad, or tilt/move phone with 体感空鼠 on | `CGEventCreateMouseEvent` MouseMoved |
| Left click | 1-finger tap | LeftMouseDown + Up |
| Double click | two quick taps | Left down/up with clickState 1,2 |
| Drag | 1-finger long-press (360 ms), then move | LeftMouseDown, MouseDragged…, LeftMouseUp on lift |
| Right click | 2-finger tap | RightMouseDown + Up |
| Scroll | 2-finger vertical slide | pixel ScrollWheel (direction configurable) |
| Voice / text | type with iOS keyboard dictation, tap 发送 | `pbcopy` → `⌘V` → optional `⏎` → restore clipboard |
| Keys | 删除 / Esc / ⏎ buttons, 仅粘贴 | Backspace / Escape / Return |

Phone UI: settings sheet for touchpad sensitivity, gyro sensitivity, gyro X/Y invert, scroll invert, auto-Enter after send. Screen Wake Lock keeps the page alive; the phone stays connected with auto-reconnect.

## Quick start (Mac)

Requirements: macOS, Python 3.10+ (tested on 3.15), `openssl` (or `mkcert`), and **Accessibility permission** for the terminal app you launch from.

```bash
cd /Users/qchailqin/orca/projects/PocketDeck
./run.sh
```

`run.sh` creates `.venv`, installs dependencies, and starts the server. It prints a terminal **QR code** for the preferred https URL (scan it with the iPhone Camera app), plus the plain URLs as a fallback:

```
  [QR code]

  [推荐·体感/语音]  https://192.168.1.20:47800/?t=4f3a...
  [纯HTTP·仅触控/键盘] http://192.168.1.20:47801/?t=4f3a...
```

Scan the QR (or open the **https** URL in iPhone Safari, same Wi-Fi). The `?t=` token is stored in `localStorage` and stripped from the URL, so you can add to Home Screen and open it again without it.

Useful flags: `--check` (print IPs, cert mode, AX permission, token), `--regenerate-cert`, `--new-token`, `--https-port`, `--http-port`, `--no-https`, `-v`.

## Required permissions / certificates

1. **Accessibility (辅助功能)** — without it the server cannot synthesize mouse/keyboard events. It will print an AX warning; grant it to the terminal you run `run.sh` from:
   *System Settings → Privacy & Security → Accessibility →* enable Terminal / iTerm / Orca. Then restart `run.sh`. Verify with `./run.sh --check` (`accessibility: granted`).
   *(Synthetic events are also dropped while a Secure Input password field is focused.)*
2. **HTTPS trust on the phone** — gyroscope (`DeviceMotionEvent`) and any microphone APIs only work in a secure context. 
   - **Best:** install [mkcert](https://github.com/FiloSottile/mkcert) (`brew install mkcert`), then restart `./run.sh` (it auto-switches to mkcert and prints the CA path). On the iPhone scan the second QR in the banner (or open `http://<mac-ip>:47801/ca.mobileconfig`), allow the profile download, install it via *Settings → Downloaded Profile* (or *General → VPN & Device Management*) — it is named **PocketDeck Root CA**, signed by `mkcert …` — then enable full trust in *Settings → General → About → Certificate Trust Settings* (the entry is the mkcert certificate). Fully trusted, no warnings. (`/ca.pem` is also available as a plain certificate download.) On the Mac itself, `mkcert -install` trusts the CA for desktop browsers.
   - **Without mkcert:** a self-signed cert is generated. On iPhone Safari tap *Show Details → Visit this website*, which allows motion sensors in iOS 13+ after a tap. If gyro still reports "授权失败/不支持", tap the address bar "aA" → Website Settings and check Motion & Orientation Access, or trust the CA as above.
3. **Local Network** (iOS 14+) — allow when Safari asks.

## Using it

1. Start `./run.sh`, scan the terminal QR code with the iPhone Camera app.
2. **Touchpad:** drag a finger to move the cursor; tap to click; hold ~0.4 s then move to drag-and-drop; two-finger tap = right-click; two-finger slide = scroll.
3. **体感空鼠:** tap the button, allow Motion & Orientation access. Rotate your wrist left/right and tilt up/down to steer the cursor; still tap the touchpad to click.
4. **Voice:** tap the textarea → iPhone keyboard appears → tap the 🎤 dictation key → speak → tap 发送. The text is pasted into whatever Mac field is focused, then Returns (configurable). Tap 收起键盘 to bring back the touchpad. 仅粘贴 pastes without Enter; 🗑 清空 only clears the phone draft.

## Configuration

Server state lives in `~/.config/pocketdeck/`: `state.json` (token), `cert.pem` / `key.pem`, `cert-meta.json`. Override the directory with `POCKETDECK_STATE_DIR` env var. Phone-side settings are per-device in `localStorage`.

## Troubleshooting

- **Cursor doesn't move / text doesn't paste:** AX permission missing — check `./run.sh --check`; grant to the exact app running Python and restart.
- **页面提示"未配对" or 401:** token mismatch after `--new-token` — reopen the printed link.
- **HTTPS page won't load on phone:** firewall blocking port 47800/47801, or phone on another VLAN/guest network. Check with `curl -k https://<mac-ip>:47800/healthz`.
- **Gyro unavailable:** watch for iOS Safari's "Motion & Orientation Access" setting; must be HTTPS via LAN IP or `.local` (not `localhost`).
- **mkcert CA not trusted:** reinstall CA profile and enable it in *Certificate Trust Settings*.
- **Text pasted into the wrong place:** pasting always goes to the currently focused Mac field; make sure the target field is focused before tapping 发送.
- **Menu bar app?** Not yet — run `./run.sh` from a terminal.

## Roadmap (not in MVP)

- Native Swift menu-bar app + `.app` bundle (no terminal needed), auto-start.
- Configurable modifier/combo key buttons and on-site keyboard (not just phone IME dictation).
- mDNS discovery (`pocketdeck.local`) and QR code in the banner for instant pairing.
- Wake the Mac / prevent sleep; multiple phones; app-specific profiles; scroll acceleration; cursor speed curve.
- Optional on-device Speech framework streaming for languages without iOS dictation.

## Research notes (why not off-the-shelf?)

Existing open-source options were surveyed (GitHub API, Nov 2026): no project combines iPhone gyro air-mouse + Mac touchpad + phone-dictation-to-Mac paste. Closest: `rahatsagor/CmdPalm` (macOS 15+ Apple Silicon, browser touchpad + voice typing, AGPL-3.0 — no iPhone gyro, license too restrictive to copy), `diegoyleowu/VoiceBridge` (macOS voice paste+Cmd+V+Enter, MIT — needs separate voice input), `yaozixi79-netizen/air-remote` (Android/Windows gyro). PocketDeck implements the missing Mac/iPhone path.

## Project layout

```
PocketDeck/
├─ pocketdeck/
│  ├─ __main__.py       # CLI flags, --check
│  ├─ config.py         # ports, token, state dir
│  ├─ certs.py          # mkcert or openssl self-signed cert with LAN SANs
│  ├─ input_control.py  # Quartz mouse/keyboard synthesis, AX check
│  └─ server.py         # aiohttp HTTPS + HTTP + WebSocket server
├─ web/
│  ├─ index.html        # phone UI (touchpad, gyro toggle, voice box, settings)
│  ├─ style.css
│  ├─ app.js            # touch/gyro handling, WS protocol, dictation handoff
│  ├─ manifest.webmanifest / icon.svg  # PWA "Add to Home Screen"
├─ docs/DESIGN.md       # architecture & protocol
├─ run.sh               # one-command launcher
└─ requirements.txt
```

## License

MIT.
