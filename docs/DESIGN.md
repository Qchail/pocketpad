# pocketpad — Design

## Architecture

```
┌──────────────────── Phone (Safari / Chrome / PWA) ─────────────────────┐
│  web/app.js                                                            │
│  ├─ touchpad: Pointer Events (multi-pointer state machine)             │
│  ├─ voice: textarea ← system keyboard dictation; 发送 button           │
│  ├─ image/file: POST /upload-image|upload-file → clipboard → ⌘V       │
│  └─ all deltas batched once per requestAnimationFrame → WebSocket      │
└───────────────────────────────┬────────────────────────────────────────┘
                                │ wss://<mac-ip>:47800/ws?t=<token>
                                │ (http://<mac-ip>:47801 fallback, tcp only)
┌───────────────────────────────▼────────────────────────────────────────┐
│  Mac: python -m pocketpad (aiohttp, asyncio loop)                     │
│  ├─ TLS: mkcert CA cert, else openssl self-signed with LAN SANs        │
│  ├─ static: web/ (index.html, app.js, style.css, manifest, icon)       │
│  └─ single-thread ThreadPoolExecutor → InputController.handle(msg)     │
│       └─ pyobjc Quartz: CGEventCreateMouseEvent / CreateKeyboardEvent  │
└────────────────────────────────────────────────────────────────────────┘
```

Why this shape:

* **Https is the default, HTTP stays as fallback.** Secure origins are needed for PWA install/secure-only APIs and let mobile browsers persist the app nicely; touchpad/paste still work over the HTTP port. We serve real HTTPS on the LAN with a certificate carrying every local IPv4 (and `localhost`, `.local`) as SANs, so either mkcert-trusted or one-tap "visit anyway" works. A plain HTTP port stays up only as a fallback for touchpad/paste on networks where TLS is blocked.
* **Python + pyobjc over Swift** for the MVP: no Xcode project, no codesigning/entitlement cycle — the only OS-level requirement is the Accessibility (TCC) grant for the terminal process. The native Swift menu-bar app is a later distribution wrapper around the same protocol.
* **Phone keyboard dictation over Whisper.** The user asked "对着手机说话 → 输入到对话框". Reusing the phone's system keyboard dictation (Siri on iOS, Gboard / third-party IMEs on Android) gives free, accurate speech-to-text inside an ordinary `<textarea>`; we only need to ship text across. No audio capture, no model download, no privacy concern. (Streaming audio with native speech frameworks is a future option for languages without system dictation.)
* **All input synthesized on the Mac**, never as browser DOM events. That's what lets one phone drive any app — terminal, VS Code, browser — wherever the Mac's focus is.

## Wire protocol (JSON over WebSocket)

All messages are JSON objects with a `type`. Invalid JSON, oversized text (>20 000 chars) and unknown types are ignored; the connection is authenticated once via `?t=<token>` (random URL-safe 24 bytes, persisted in `~/.config/pocketpad/state.json`). Unauthorised upgrades get 401.

| type | fields | effect |
| --- | --- | --- |
| `ping` | `t` | reply `{"type":"pong"}` (keeps connection warm / latency estimate) |
| `move` | `dx`, `dy` (integer px) | accumulate fractional px, post MouseMoved (or *Dragged* while a button is held) |
| `click` | `button` (`left`/`right`), `count` (1–3) | down/up at current cursor location, click state incremented per click |
| `down` / `up` | `button` | hold/release button (long-press drag) |
| `scroll` | `dy`, `dx` (px) | pixel scroll (vertical + horizontal); **`dy > 0` scrolls content downward**, converted to Quartz's inverted sign inside `InputController.scroll`; `dy`/`dx` clamped ±2000 per event |
| `zoom` | `dy` | two-finger pinch → smooth macOS Accessibility screen zoom; `dy` is continuous finger-spread px, mapped to native `NX_ZOOM` gesture deltas (`0.5 delta/px`, ±8 per event) |
| `gesture` | `name` (`swipe`), `dir` (`up`/`down`/`left`/`right`) | three-finger swipe → macOS shortcuts: Ctrl+Up Mission Control, Ctrl+Down App Exposé, Ctrl+Left/Right spaces (finger left → Ctrl+Right = next space) |
| `key` | `combo` e.g. `delete`, `enter`, `escape`, `cmd+c`, `cmd+shift+v` | synthetic key down/up with modifier flags |
| `paste` | `text`, `enter` (bool) | snapshot clipboard → `pbcopy` → `⌘V` → (optionally `⏎` after 120 ms) → restore the previous clipboard on a 1.0 s timer |
| `release` | — | release all held mouse buttons (sent by the server on disconnect) |

Client-side batching: the touchpad only accumulates `moveX/moveY/scrollAccX/scrollAccY` (+ momentum); the `requestAnimationFrame` loop flushes rounded integers. This coalesces 120 Hz touch samples into one message per frame and avoids socket backpressure on the phone.

Image and file paste use HTTP endpoints so multi-megabyte payloads never travel through `MAX_TEXT`-limited WebSocket text frames. `POST /upload-image?t=<token>` (≤ 32 MB, `Content-Type: image/*`) writes the bytes to a temp file, converts them to PNG with `sips`, puts PNG/TIFF on the macOS pasteboard, sends `⌘V`, and restores the previous clipboard when it is still our image. `POST /upload-file?t=<token>&name=<encoded-filename>` (≤ 100 MB, any content type) keeps the file under `~/.config/pocketpad/received/` (sanitized filename, collision suffix), writes its `public.file-url` to the pasteboard, sends `⌘V`, and restores the previous clipboard when it is still our file URL. Live text sync treats AX attachment placeholders (`图片 #N` / `image #N` and `文件：name` / `file: name`) as an immutable prefix and mirrors only the editable suffix after the last placeholder; `live_state` returns that suffix, `live_text` updates only the suffix (keyboard end navigation in rich editors, corrected AX range for replacement, never touching the prefix), and after a successful image or file paste the phone resets its baseline with `requestLivePull()` so typing continues to sync without overwriting attachments. The phone's **附件** button opens the system picker directly (photo library / camera / Files, multi-select via a single `<input type="file" multiple>`); image types route to `/upload-image` (PNG paste), everything else routes to `/upload-file` (file attachment). As soon as files are chosen, pending preview tiles are rendered above the phone's buttons from local object URLs with a spinner and dimmed media; pending tiles are not persisted, and each is replaced in place by a thumbnail/file tile with an **已贴** badge once its upload succeeds (removed on failure with an error note); tapping a thumbnail opens a full-screen viewer overlay that loads the original image from IndexedDB (keyed by preview id, falling back to the strip thumbnail if absent or undecodable; panel geometry stays frozen while it is open, and closing it refocuses the draft); the list (including downscaled JPEG data-URL thumbnails) is persisted in `localStorage` under `pocketpad_attach_previews_v1` so it survives refreshes/restarts, with a trailing **+** button that reopens the picker to append more attachments and an explicit **清空附件** button (≤ 24 items, oldest dropped on quota). Tapping **清空附件** sends `clear_attachments` over the WebSocket; `InputController.clear_live_attachments()` checks the focused Mac field for attachment tokens (`_live_has_attachment`), selects all + deletes, restores the editable suffix text, verifies no attachment token remains, and only then does the phone drop its previews/localStorage. If no editable field is focused (or verification fails), the phone keeps the previews and shows the error note. While the native picker is pending (`pickPending`) or files are uploading (`fileBusy`), `syncViewport` freezes the keyboard-up geometry (and does not close the input panel when iOS dismisses the keyboard), so the panel stays put behind the floating system sheet instead of sliding down; `change`/`cancel` immediately call `focusDraft()` in the picker-close user gesture to bring the keyboard back, before the async upload starts; the picker guard lasts up to 5 minutes.

## Phone input handling

* **Pointer Events** with `pointerId` map; `touch-action: none` on the pad.
* State machine: 1 pointer → drag/click; 1 pointer held ≥ 380 ms without moving >14 px → right click; quick second tap (within 400 ms / 48 px) must rest ≥140 ms before moving >10 px → drag-lock (`down`, double-tap-drag); a quicker second-tap slide is treated as plain cursor movement (never blocking ordinary cursor motion while the decision is pending); second tap lifted without movement → double click; two-finger quick tap no longer right-clicks (long-press is right click); 2 pointers → `web/two_finger.js` classifies once per gesture from a 110 ms sliding motion window (at least 60 ms elapsed): centroid travel ≥8 px and ≥1.25× spread change locks `scroll`; spread change ≥11 px and ≥1.35× centroid travel locks `zoom`, requiring either opposite-direction finger motion along the finger axis or an anchored one-finger pinch after 140 ms; ambiguous motion falls back to the dominant component after 240 ms. The lock lasts until both fingers lift, so a noisy first frame or a second finger joining a scroll late can never turn the rest of a scroll into a zoom. On the locking frame the classifier catches up with motion accumulated since the gesture started; scroll then sends centroid-based 2D movement with momentum (v×0.94/frame), zoom sends finger-spread deltas with a 1.5 px deadband and same-direction gating → continuous `zoom` deltas; resting-finger jitter cannot accumulate; 2-finger quick tap (<420 ms, <12 px travel) → right click; ≥3 pointers → swipe fires a `gesture` once the centroid travels >55 px on the dominant axis, remaining fingers are suppressed (`mode='done'`) so they never become a click/scroll; quick single taps within 300 ms and 40 px → double click. `scrollSens` (0.3–3.0, was missing from DEFAULTS → `undefined` made scroll accumulator NaN, the 2026-12-26 two-finger-scroll bug) is now in DEFAULTS and exposed in the settings sheet.
* **Voice and attachment flow:** focus textarea → phone keyboard appears → user taps its dictation mic → speaks → taps 发送. The 附件 button opens the system picker directly, and files pasted into the textarea are uploaded as well; each success adds a thumbnail/file tile with an **已贴** badge above the phone's buttons and refreshes the live baseline (`requestLivePull()`). A successful upload ends live text mirroring and switches Send to append mode. The app blurs/hides the keyboard only when the user taps 收起键盘 or when Mac focus leaves the text input, so the keyboard never collapses on a normal 文件 picker cancel.
* **Wake lock:** `navigator.wakeLock.request('screen')` on load and on every visibility change / pointerdown; rejected silently if unavailable. At ~6 %/h it keeps the page alive while you're in the chair.
* **PWA:** manifest + SVG icon enable Add to Home Screen; token is captured from `?t=` once and kept in `localStorage`, then stripped from the URL.

## Security model

* LAN-only, bearer token in query string; no cookies, no CORS-open endpoints; everything outside `/`, `/static`, `/healthz`, `/ws` is 404. `/healthz` exposes only ok/version/AX state.
* Anyone on the same LAN with the token can control the cursor — don't expose the ports to the internet (no port-forwarding). Rotate with `--new-token` (requires reopening the new link).
* Phone→Mac text goes through the clipboard; the previous clipboard is restored after 0.6 s. A host-level Secure Input field suppresses synthetic keystrokes (macOS behaviour, unsolvable from user space).

## `InputController` internals

* `_pending_x/_pending_y` accumulate fractional deltas; `move()` rounds and emits. If a button is held, it emits `kCGEventLeftMouseDragged` (6) / `kCGEventRightMouseDragged` (7) at the current position instead of `MouseMoved` (5), which is what drag-and-drop and text selection need. Mouse events are posted at `kCGSessionEventTap` with delta fields: when macOS Accessibility Zoom is active, HID-tap coordinates are scaled around the zoom anchor (making the cursor stall before the screen edge and clicks land off-target), while session-level events use normal screen coordinates. When the pointer is on a zoomed display, `_zoom_edge_pan()` uses the same coordinate model as Accessibility Zoom: the CGEvent pointer is in desktop/content coordinates, while the visible content viewport is a rectangle of size `display_size / zoom_factor` centred on the SkyLight zoom origin (`SLSGetZoomParametersForDisplay` / `SLSSetZoomParametersForDisplay`). At the magnified viewport's edge (not the physical display edge), the origin pans 1:1 with the content delta while the on-screen pointer stays pinned 40px inside the visible edge; only after the viewport reaches the display edge does the pointer continue into the next display. Delta fields are omitted while zoomed to avoid any interference with macOS's own zoom handling.
* `click()` requests the current cursor position via `CGEventGetLocation(CGEventCreate(None))`, and posts down+up per click with `kCGMouseEventClickState` set to 1..count.
* `zoom()` posts native `NX_ZOOM` gesture events (event type 28, field 11 = signed delta) at `kCGSessionEventTap`, which macOS Accessibility Zoom's modifier/scroll gesture listener consumes and animates smoothly (≈1% factor per delta). This replaces the old repeated `⌥⌘=/⌥⌘-` key chords that made zoom stepped and blocked the mouse. Requires `closeViewScrollWheelToggle=1` (“Use scroll gesture with modifier keys to zoom”); the player accumulates fractional deltas in `_screen_zoom_acc`, clamps each event to ±8, and resets residual on direction change.
* `key()` maps names to ANSI virtual key codes (`KEY_CODES`), splits `+` combos, and posts real modifier down/up around the key via `_send_key_events()`.
* `paste()` reads `pbpaste` bytes, writes text via `pbcopy`, sleeps 50 ms, then synthesizes `cmd+v`; with `enter=True` sleeps 120 ms and taps Return; a daemon thread restores old clipboard bytes after 0.6 s.
* `accessibility_trusted()` calls `AXIsProcessTrusted` via `ctypes` on `/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices` — so `pyobjc-framework-Quartz` alone suffices (no extra ApplicationServices wheel). It is checked once in the banner and in `/healthz`.

## Known limitations

* No native app (PWA only): cannot read hardware volume buttons, cannot run in background when the mobile browser suspends the page (screen on + PWA + wake lock mitigates), no true "hold mouse button" tactile feedback.
* Single phone, single `ThreadPoolExecutor` worker serialises all events (intentional ordering guarantee; ~10 k events/s ceiling, far above human input).
* Self-signed cert flow: Safari on iOS may require "Show Details → Visit" and Chrome on Android "Advanced → Proceed" after each cert regeneration.
* Synthetic `⌘V` is ignored in Secure Input contexts and when the target app is not focused on the Mac.
* mkcert not bundled; without it the first visit shows a certificate warning.

## Extension points

* Swap `InputController` for a remote-agent transport (e.g. a small daemon on another Mac) — protocol is transport-agnostic JSON.
* Add `combo`/`text` buttons to the phone UI by sending existing `key`/`paste` messages; no server changes.
* Add mDNS advertisement (`zeroconf`) and `/qr.svg` for pair-once UX.

## History

Derived from a Nov 2026 design session after surveying open-source phone-remote projects (CmdPalm, VoiceBridge, AirDeck, air-remote, AirType, KDE Connect, OpenCouchpad). MVP scope: full-screen MacBook-style trackpad (move/click/double/drag/right-click/2D scroll/pinch zoom/3-finger swipes) + collapsible system-dictation-to-Mac paste with optional Return + phone/app settings + one-command launch.
