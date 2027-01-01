# pocketpad

<p align="center">
  <img src="web/icon.svg" width="128" height="128" alt="pocketpad icon">
</p>

<p align="center">
  <b>Turn your phone into a full-screen Mac trackpad and voice keyboard.</b><br>
  No app. No account. Just your browser — iOS or Android.
</p>

<p align="center">
  <a href="#quick-start"><img alt="Platform" src="https://img.shields.io/badge/platform-macOS%20%7C%20iOS%20%7C%20Android-black"></a>
  <a href="requirements.txt"><img alt="Python" src="https://img.shields.io/badge/python-3.10%2B-blue"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green"></a>
  <a href="https://github.com/Qchail/pocketpad/pulls"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-brightgreen"></a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a>
</p>

---

<p align="center">
  <img src="docs/before.jpg" width="430" alt="Before: sitting upright at a desk typing on a keyboard and mouse">
  &nbsp;&nbsp;
  <img src="docs/after.jpg" width="430" alt="After: reclining in an office chair with legs crossed, controlling a Mac by voice from a phone">
</p>
<p align="center">
  <sub>Before: sitting upright, reaching for keyboard and mouse</sub> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; → &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; <sub>After: reclining, controlling your Mac by voice from a phone</sub>
</p>

**Lean back. Your Mac is in your hand.**

Coding, writing docs, editing a spreadsheet, replying to messages — you don't have to sit bolt upright and reach for the keyboard.

pocketpad turns your whole phone screen into a Mac trackpad and voice keyboard. Lean back, hold the phone, and your cursor and your words follow your lead.

- **Your posture, unfettered.** No more being tied to the desk and mouse. Leaning back is far more comfortable than sitting straight — recline however you like.
- **Talk instead of type.** Tap **⌨ 输入** and type or dictate with your system keyboard — the phone input mirrors the focused Mac field both ways: existing text appears on the phone when you open input, and text plus caret/selection sync live in either direction (typing, edits, deletions, and cursor moves all mirror); hit **发送** to finish and optionally submit with Enter.
- **Images and files too.** Tap **附件** to open the system picker directly (photo library / camera / Files; multi-select and clipboard paste supported). Uploaded items show as thumbnails/file tiles with an **已贴** badge above the phone's buttons. Images are pasted at the caret of the focused Mac field; other files are saved to `~/.config/pocketpad/received/` on the Mac and pasted as file attachments. Live text mirroring stays on for the editable text after the attachment; typing or editing on either side updates only that suffix, never the attachment itself.
- **Readable from farther away.** Reclining puts your eyes farther from the screen, so pinch with two fingers to zoom into the page.
- **Every gesture, intact.** Tap to click, long-press to right-click, double-tap-and-hold to drag; for press-then-slide flows like screenshot selection, the bottom-left **Hold / Release** button locks and releases the left mouse button; two-finger swipe to scroll and pinch to zoom; three fingers left/right for Spaces, up/down for Mission Control, pinch for Launchpad; shake the trackpad to magnify and center the pointer.
- **On-screen shortcut keys.** Keep buttons like **快捷键1 / 快捷键2** at the bottom of the phone screen; one tap sends the configured key combo or double-press to your Mac. Customize the label, modifiers, key, and double-press from **设置 → 屏幕快捷键** with the built-in virtual keyboard (tap modifiers, then a main key; **More** adds F1–F12, symbols, and page keys), or long-press a button to edit it.


## Why pocketpad

- **No native app, no signing, no expiry.** The phone is just a PWA served by a local HTTPS + WebSocket server running on the Mac — add it to your home screen from Safari on iPhone or Chrome on Android. No app store, no provisioning profile, no TestFlight, no 7-day rebuild.
- **Voice without audio streaming.** Your phone's system keyboard dictation (Siri dictation on iPhone, Gboard / other IMEs on Android) does the speech-to-text. The Mac only receives text, then does `pbcopy` → `⌘V` → optional `⏎` and restores your clipboard. No Whisper, no audio upload, no model download.
- **Native macOS input.** Every event is synthesized with Quartz `CGEvent` — cursor, scroll, zoom, Spaces, Launchpad, keys — so one phone can drive any app, not just browsers.
- **Never floods the wire.** Touch deltas are batched once per animation frame into a single WebSocket message, coalescing 120 Hz touch sampling into one small packet per frame.
- **LAN-only and token-paired.** Random bearer token in the pairing URL; no cloud, no telemetry.

## Features

### Gestures

| Gesture | Phone action | Mac action |
| --- | --- | --- |
| Move cursor | 1-finger drag | `MouseMoved` |
| Left click | 1-finger tap | left down + up |
| Double click | two quick taps | down/up with click state 1 → 2 |
| Drag & drop | double-tap, then hold and move | `LeftMouseDown`, `MouseDragged…`, `LeftMouseUp` |
| Right click | 1-finger long press (≥ 380 ms) | right down + up |
| Right click (alt) | 2-finger quick tap | right down + up |
| Scroll | 2-finger slide (vertical + horizontal, momentum) | pixel `ScrollWheel` (invertible) |
| Screen zoom | 2-finger pinch | macOS Accessibility Zoom (`NX_ZOOM`), smooth and stepless |
| Mission Control / App Exposé | 3-finger swipe up / down | `Ctrl+↑` / `Ctrl+↓` |
| Switch Spaces | 3-finger swipe left / right | continuous Space switch (Dock swipe) |
| Launchpad | 3-finger pinch in / out | open / close Launchpad |
| Find pointer | shake the touchpad quickly | enlarges the cursor and centers it on screen |

### Text & voice

- Tap **⌨ 输入**, type or use your system keyboard's mic to dictate (Siri on iPhone, Gboard / other IMEs on Android); the phone input opens with the focused Mac field's existing text and stays in two-way sync, including edits, deletions, and caret/selection moves. Tap **发送** to finish the input session — optionally followed by Return.
- Tap **附件** to open the system picker directly (photo library / camera / Files, multi-select). You can also paste files into the textarea. Images (PNG / JPEG / HEIC, etc.) are converted to PNG and pasted at the caret of the focused Mac field. Other files (≤ 100 MB) are saved to `~/.config/pocketpad/received/` on the Mac and pasted as file attachments. As soon as files are chosen, a dimmed local preview with a spinner appears above the phone's buttons; after each upload succeeds it becomes a thumbnail/file tile with a **已贴** badge above the phone's buttons so you can confirm what reached the Mac (tap a thumbnail to view the original full-screen on the phone; originals are stored in IndexedDB; closing returns to the input panel without collapsing it); the list is saved on the phone (thumbnail in `localStorage`) and survives refreshes/restarts a **+** button at the end of the strip lets you add more images or files at any time; tapping **清空附件** deletes the attachments from the focused Mac input field as well as the phone-side previews (typed text is kept; if the Mac field is no longer focused, the previews stay so nothing is silently left behind). Tapping **发送** clears the phone-side attachment previews for that compose session. After an attachment is pasted, the phone mirrors only the text after it; typing on either side updates that suffix without overwriting attachments.
- **清空文字** clears the phone draft and the text already synced into the Mac field (attachments are cleared separately via the 清空附件 button on the preview strip).
- Focus-aware: when a text field gains focus on the Mac, the input panel can pop up automatically (toggle in settings).
- Phone-side settings: touchpad sensitivity, scroll sensitivity, invert scroll, auto-Enter after send, auto-open input panel.
- Screen Wake Lock keeps the page alive; WebSocket auto-reconnects with backoff.

## Quick start

**Requirements:** macOS, Python 3.10+ (tested on 3.15), `openssl` (built in) or [mkcert](https://github.com/FiloSottile/mkcert), a phone (iPhone / Android) on the **same LAN**, and Accessibility permission for the terminal you launch from.

```bash
git clone https://github.com/Qchail/pocketpad.git
cd pocketpad
./run.sh
```

`run.sh` creates `.venv`, installs the dependencies, builds the tiny native Dock-swipe helper (Objective-C, compiled with `clang` if available), and starts the server. It prints a terminal **QR code** for the recommended HTTPS URL plus fallback links:

```
  [QR code]

  [推荐·语音与PWA]  https://192.168.1.20:47800/?t=4f3a...
  [纯HTTP·仅触控/键盘] http://192.168.1.20:47801/?t=4f3a...
```

**First-time order matters:** if you want a trusted certificate (recommended, and required for Add to Home Screen), install the CA **first** — when mkcert is active the banner prints ① the CA install QR (iPhone: profile at `/ca.mobileconfig`; Android: open `http://<mac-ip>:47801/ca.pem` in the browser) with install/trust steps, then ② the touchpad QR. Install and trust the CA for your platform, then scan ②. You can also skip ① entirely and choose to continue past the certificate warning (iPhone Safari: *Show Details → Visit this website*; Android Chrome: *Advanced → Proceed*), at the cost of the warning coming back on later sessions.

The `?t=` token is stored in `localStorage` and stripped from the URL, so you can **Add to Home Screen** and reopen it later like an app.

> [!IMPORTANT]
> The phone and the Mac must be in the **same Layer-2 network**. If the Mac sits behind a second NAT/repeater (check: `traceroute <phone-or-router-ip>` showing an extra hop, or different `/24` subnets), the phone cannot reach the server — see [Troubleshooting](#troubleshooting).

### Check everything first

```bash
./run.sh --check
```

Prints version, Accessibility grant status, LAN IPs, certificate mode, and the pairing token without starting the server.

### macOS menu-bar app (optional)

```bash
./scripts/build_mac.sh     # builds dist/pocketpad.app (PyInstaller)
open dist/pocketpad.app
```

The app lives in the menu bar and pops a pairing QR window on launch. Its menu can re-show the QR code, copy the access URLs / root-CA URL, regenerate the token, check Accessibility permission, and open the log folder. Grant **System Settings → Privacy & Security → Accessibility** to `pocketpad` and relaunch it after the first install. The packaged app shares `~/.config/pocketpad/` and the pairing token with the dev checkout. For a Developer ID signature:

```bash
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" ./scripts/build_mac.sh
```

## Permissions & HTTPS

### 1. Accessibility (辅助功能)

Without it the server cannot synthesize mouse/keyboard events. Grant it to the **terminal app** you run `./run.sh` from (or to `pocketpad.app` when using the menu-bar build):

*System Settings → Privacy & Security → Accessibility → enable Terminal / iTerm / your terminal app*, then restart `./run.sh`. Verify with `./run.sh --check`.

Also note: synthetic keystrokes are dropped while a password field has **Secure Input** active.

### 2. Trusted HTTPS on the phone (recommended)

HTTPS unlocks PWA install and secure browser APIs (screen wake lock, motion sensors, etc.). Two modes:

**mkcert (recommended).** Install `mkcert` (`brew install mkcert`), restart `./run.sh`; it switches automatically and prints the CA install QR and URLs:

- **iPhone:** Scan the CA QR (or open `http://<mac-ip>:47801/ca.mobileconfig` on the phone) → allow the profile download → install **pocketpad Root CA** in *Settings → Profile Downloaded* (or *General → VPN & Device Management*) → enable full trust in *Settings → General → About → Certificate Trust Settings*.
- **Android:** Open `http://<mac-ip>:47801/ca.pem` in the phone browser to download the certificate → import it under *Settings → Security → Encryption & credentials → Install a certificate → CA certificate* (wording varies by OEM).

That's a one-time step; the same root CA (and `mkcert -install` on the Mac) keeps working across restarts and IP changes, because certificates are re-issued for the new IPs automatically.

**No cert install needed.** Whether the cert comes from mkcert or from the built-in openssl fallback, you can skip installing the CA entirely: continue past the browser warning (iPhone Safari: tap *Show Details → Visit this website*; Android Chrome: tap *Advanced → Proceed*) and everything works for that session. The plain-HTTP port (47801) also works as a fallback for touchpad and paste.

Installing and trusting the CA (steps above) buys you two conveniences instead of one-tap bypass: no warning after the browser restarts or after the certificate is re-issued for a new IP, and **Add to Home Screen / standalone PWA launches work reliably** (the bypass is not persisted in standalone mode, where you'd otherwise get a blank page).

### 3. Local Network permission

Allow it when Safari asks on iPhone (Android normally needs no separate prompt; allow it if your ROM asks). For pinch-to-zoom, enable the system zoom gesture once on the Mac:

*System Settings → Accessibility → Zoom → Use scroll gesture with modifier keys to zoom*.

## Usage

1. Start `./run.sh` (or the menu-bar app). On first run, trust the CA (step ①) if you want a clean browser/PWA experience, then scan the touchpad QR (step ②).
2. Put the phone flat and use the whole screen as the touchpad. See the gesture table above.
3. Tap **⌨ 输入** → the textarea focuses and the system keyboard appears → tap the 🎤 dictation key on the keyboard (Siri on iPhone, Gboard / other IMEs on Android) → speak → tap **发送**. The text is pasted into whatever Mac field is focused and, by default, followed by Return.
4. To send images or files, tap **附件** at the bottom of the input panel to open the system picker (photo library / camera / Files, multi-select); you can also paste files into the textarea. Uploaded images/files appear as thumbnails/file tiles with a **已贴** badge above the phone's buttons. Images are pasted at the caret of the focused Mac field; other files are saved to `~/.config/pocketpad/received/` on the Mac and pasted as file attachments. Type additional text to mirror it after the attachment, then tap **发送** to send.
5. Tap **关闭** to hide the input panel and return to the touchpad.

## Configuration

Server state lives in `~/.config/pocketpad/`:

| File | Purpose |
| --- | --- |
| `state.json` | pairing token |
| `cert.pem` / `key.pem` | TLS certificate with all local IPs as SANs |
| `cert-meta.json` | cert mode, names, and CA path |
| `pocketpad.log` | menu-bar app log |
| `received/` | files sent from the phone (plain files are stored here; images are pasted directly without saving) |

Override the directory with the `POCKETPAD_STATE_DIR` environment variable. Phone-side settings are stored per-device in `localStorage`.

### CLI flags

| Flag | Default | Description |
| --- | --- | --- |
| `--https-port PORT` | `47800` | HTTPS / WebSocket port |
| `--http-port PORT` | `47801` | plain HTTP fallback port |
| `--bind ADDR` | `0.0.0.0` | listen address (use `127.0.0.1` for local-only) |
| `--no-https` | off | disable the HTTPS listener |
| `--no-http` | off | disable the HTTP fallback listener |
| `--new-token` | off | rotate the pairing token (old links stop working) |
| `--regenerate-cert` | off | force a new TLS certificate |
| `--check` | off | print environment diagnostics and exit |
| `-v`, `--verbose` | off | verbose logging |

## Security

- Everything stays on your LAN. **Do not port-forward** 47800/47801 to the internet.
- Control requires the bearer token from the pairing URL. Anything without the token is rejected by `/ws` and `/tap`.
- Rotate the token with `--new-token` if it leaks; reopen the new link on the phone.
- The server never captures audio and never stores what you type.

## Troubleshooting

| Symptom | Likely cause / fix |
| --- | --- |
| White screen or "cannot open page" on the phone | Phone and Mac are not on the same LAN — check for different `/24` subnets, guest Wi-Fi, AP isolation, or a repeater/NAT behind the main router. From the Mac: `curl -k https://<mac-ip>:47800/healthz`; from the phone open `http://<mac-ip>:47801/?t=<token>`. |
| Cursor doesn't move / text doesn't paste | Accessibility permission missing. `./run.sh --check` should show `已授予 ✓`; grant it to the exact app running Python (or `pocketpad.app`) and restart. |
| Page shows "尚未配对" | The token in `localStorage` no longer matches (e.g. after `--new-token`). Reopen the printed link with `?t=…`. |
| HTTPS page won't load on phone | Firewall blocking 47800/47801; or the cert does not cover the current IP (restart the server to re-issue). `curl -k https://<mac-ip>:47800/healthz` isolates it. |
| A click lands somewhere unexpected | The focus watcher popped the input panel; or you tapped the pad instead of a system keyboard button. Toggle auto-open in settings. |
| Text pasted into the wrong field | Pasting goes to whatever is focused on the Mac — tap the target field first (or let auto-open focus it). |
| Image / file won't paste | Make sure an editable text field is focused on the Mac and that the target app accepts pasted attachments. Images are limited to 32 MB (PNG / JPEG / HEIC, etc. are converted to PNG first); other files are limited to 100 MB, saved to `~/.config/pocketpad/received/`, then pasted as file attachments. |
| Two-finger scroll feels wrong | Tune scroll sensitivity / invert scroll in the phone settings sheet. |
| How do I use it on iPhone? | Open the tokenized HTTPS link in Safari and use **Add to Home Screen**. Without the CA, tap *Show Details → Visit this website* on the warning; with the CA, scan the `/ca.mobileconfig` QR, install the profile in *Settings → Profile Downloaded*, then enable full trust in *Settings → General → About → Certificate Trust Settings*. Voice input uses the system keyboard's 🎤 dictation (Siri). |
| How do I use it on Android? | Open the tokenized HTTPS link in Chrome and use **Add to Home Screen**. Without the CA, tap *Advanced → Proceed* on the warning; with the CA, open `http://<mac-ip>:47801/ca.pem` and import it under *Settings → Security → Encryption & credentials → Install a certificate → CA certificate* (wording varies by OEM). Voice input uses the system keyboard's dictation (Gboard, etc.). Note: some Android skins reserve three-finger gestures for screenshots or use edge-back gestures that may clash with trackpad gestures; adjust them in the system gesture settings if needed. |
| Menu-bar app logs | `~/.config/pocketpad/pocketpad.log` (menu: open log folder). |

## Roadmap

- [ ] Developer ID notarized release and Homebrew tap (`brew install --cask pocketpad`)
- [ ] Launch at login
- [ ] On-screen keyboard
- [ ] mDNS discovery (`pocketpad.local`) and QR display for instant pairing
- [ ] Wake the Mac / prevent sleep; multiple phones; app-specific profiles
- [ ] Scroll acceleration and a cursor speed curve

## Project structure

```
pocketpad/
├─ pocketpad/
│  ├─ __main__.py       # CLI flags, --check
│  ├─ config.py         # ports, token, state dir
│  ├─ certs.py          # mkcert or openssl self-signed cert with LAN SANs
│  ├─ input_control.py  # Quartz mouse/keyboard synthesis, AX, screen zoom, Launchpad
│  ├─ focus_watch.py    # tracks focused macOS text fields (auto-open input panel)
│  ├─ macos_app.py      # menu-bar app (status item, QR window, permissions)
│  ├─ paths.py          # resource paths for source and frozen builds
│  ├─ dockswipe_helper.m# tiny Objective-C helper for continuous Space switching
│  └─ server.py         # aiohttp HTTPS + HTTP + WebSocket server
├─ web/                 # phone PWA (touch gestures, WS protocol, dictation panel)
├─ docs/DESIGN.md       # architecture, wire protocol, security model
├─ app.py               # entry point for the packaged .app
├─ scripts/build_mac.sh # PyInstaller build: helper, icon, signing
├─ run.sh               # one-command launcher with auto-reload
└─ requirements.txt / requirements-dev.txt
```

## Contributing

Issues and PRs are welcome. Good first areas: gesture tuning, phone models / iOS & Android versions and ROM quirks, Windows/Linux server ports, and translation of the UI. For bigger changes, open an issue first — the wire protocol and design rationale are documented in [`docs/DESIGN.md`](docs/DESIGN.md).

```bash
./run.sh -v             # run with verbose server logs (auto-reloads on source changes)
./run.sh --check        # environment diagnostics
./scripts/build_mac.sh  # rebuild the menu-bar .app
```

## License

MIT © 2026 Qchail
