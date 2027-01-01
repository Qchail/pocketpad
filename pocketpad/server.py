"""pocketpad local server: HTTPS static app + WebSocket control channel."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import mimetypes
import plistlib
import shutil
import ssl
import tempfile
import time
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from aiohttp import WSMsgType, web

from . import __version__
from .certs import ensure_cert, local_ipv4_addresses
from .config import Config
from .focus_watch import (
    cursor_is_ibeam,
    cursor_position,
    cursor_target,
    focused_editable,
    is_control_role,
    is_hidden_element,
    point_in_element,
    point_in_front_window_bottom,
)
from .input_control import InputController, accessibility_trusted
from .paths import resource_path

WEB_DIR = resource_path("web")
log = logging.getLogger("pocketpad")

MAX_TEXT = 20000
MAX_IMAGE_BYTES = 32 * 1024 * 1024
MAX_FILE_BYTES = 100 * 1024 * 1024


@web.middleware
async def _static_no_cache(request: web.Request, handler):
    resp = await handler(request)
    if request.path.startswith("/static/"):
        # Phones (especially standalone PWAs) can hold onto cached JS/CSS
        # aggressively; force a fresh copy so frontend fixes show up immediately.
        resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
    return resp


def make_app(config: Config, controller: InputController) -> web.Application:
    app = web.Application(
        middlewares=[_static_no_cache], client_max_size=128 * 1024 * 1024
    )
    app["config"] = config
    app["controller"] = controller
    app["input_pool"] = ThreadPoolExecutor(
        max_workers=1, thread_name_prefix="pocketpad-input"
    )
    app.router.add_get("/", index)
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/debug", debug_events)
    app["debug_events"] = deque(maxlen=200)
    app["ws_clients"] = set()
    app["focus_suppress_until"] = 0.0
    app["live_clients"] = set()
    app["last_live_state"] = None
    app.router.add_get("/ca.pem", ca_cert)
    app.router.add_get("/ca.mobileconfig", ca_mobileconfig)
    app.router.add_get("/ws", websocket)
    app.router.add_post("/tap", tap_click)
    app.router.add_post("/upload-image", upload_image)
    app.router.add_post("/upload-file", upload_file)
    app.router.add_static("/static", WEB_DIR, show_index=False)
    app.on_startup.append(_on_startup)
    app.on_shutdown.append(_on_shutdown)
    return app


async def _on_startup(app: web.Application) -> None:
    app["focus_task"] = asyncio.create_task(_focus_watch_loop(app))


async def _on_shutdown(app: web.Application) -> None:
    task = app.get("focus_task")
    if task is not None:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    try:
        app["controller"].release_all()
    except Exception:
        pass
    app["input_pool"].shutdown(wait=False, cancel_futures=True)


async def _focus_watch_loop(app: web.Application) -> None:
    """Notify connected phones when focus enters or leaves a text input."""
    last: tuple[int, object] | None = None
    focus_active = False
    controller: InputController = app["controller"]
    while True:
        try:
            hit = await asyncio.to_thread(focused_editable)
        except Exception:
            hit = None
        live_clients = [
            c for c in list(app.get("live_clients", ())) if not c.closed
        ]
        if hit is not None and live_clients:
            try:
                state = await asyncio.get_running_loop().run_in_executor(
                    app["input_pool"], controller.poll_live_state, hit
                )
            except Exception:
                state = None
            if state:
                key = (hit[0], state["text"], state["selStart"], state["selEnd"])
                if key != app.get("last_live_state"):
                    app["last_live_state"] = key
                    payload = {"type": "live_state", "push": True, **state}
                    for client in live_clients:
                        try:
                            await asyncio.wait_for(client.send_json(payload), 1.0)
                        except Exception:
                            pass
        elif not live_clients:
            app["last_live_state"] = None
        # A phone-originated click is evaluated synchronously by /tap.
        # Ignore follow-up focus changes (e.g. an app focusing its chat
        # box after a sidebar click) for a short window.
        suppressed = time.monotonic() < app.get("focus_suppress_until", 0.0)
        if hit is None:
            last = None
            app["last_live_state"] = None
            if controller.axless_active():
                # AX-less app (e.g. WeChat): /tap already opened the phone
                # input panel. Treat it as focused so we don't send focus_blur
                # after the short suppression window ends.
                focus_active = True
            elif focus_active and not suppressed:
                focus_active = False
                clients = [c for c in list(app["ws_clients"]) if not c.closed]
                if clients:
                    log.info("text input focus lost; notifying %d phone(s)", len(clients))
                    for client in clients:
                        try:
                            await asyncio.wait_for(client.send_json({"type": "focus_blur"}), 1.0)
                        except Exception:
                            pass
        else:
            pid, element = hit
            controller.clear_axless_focus()
            focus_active = True
            if last is None or pid != last[0] or element != last[1]:
                last = (pid, element)
                if not suppressed:
                    clients = [c for c in list(app["ws_clients"]) if not c.closed]
                    if clients:
                        log.info("text input focused in pid %s; notifying %d phone(s)", pid, len(clients))
                        for client in clients:
                            try:
                                await asyncio.wait_for(client.send_json({"type": "focus_input"}), 1.0)
                            except Exception:
                                pass
        await asyncio.sleep(0.2)


async def index(request: web.Request) -> web.StreamResponse:
    return web.FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-store"})


def _load_ca_path(request: web.Request) -> Path | None:
    config: Config = request.app["config"]
    meta_file = config.state_dir / "cert-meta.json"
    try:
        ca = json.loads(meta_file.read_text()).get("ca")
    except Exception:
        ca = None
    if not ca:
        return None
    p = Path(ca)
    return p if p.exists() else None


async def ca_mobileconfig(request: web.Request) -> web.StreamResponse:
    """Serve the mkcert root CA wrapped as an iOS configuration profile (iPhone)."""
    log.info("serving CA profile to %s", request.remote)
    ca_path = _load_ca_path(request)
    if not ca_path:
        raise web.HTTPNotFound(text="mkcert root CA not configured")
    pem = ca_path.read_text()
    body = "".join(
        line.strip()
        for line in pem.splitlines()
        if line.strip() and not line.startswith("-----")
    )
    try:
        der = base64.b64decode(body)
    except Exception:
        raise web.HTTPInternalServerError(text="invalid CA PEM")
    profile = {
        "PayloadContent": [
            {
                "PayloadCertificateFileName": "pocketpad-RootCA.cer",
                "PayloadDescription": "pocketpad local HTTPS root CA",
                "PayloadDisplayName": "pocketpad Root CA",
                "PayloadIdentifier": "local.pocketpad.rootca",
                "PayloadType": "com.apple.security.root",
                "PayloadUUID": str(uuid.uuid4()).upper(),
                "PayloadVersion": 1,
                "PayloadContent": der,
            }
        ],
        "PayloadDescription": "Install the pocketpad local HTTPS root CA",
        "PayloadDisplayName": "pocketpad Root CA",
        "PayloadIdentifier": "local.pocketpad.ca",
        "PayloadOrganization": "pocketpad",
        "PayloadRemovalDisallowed": False,
        "PayloadType": "Configuration",
        "PayloadUUID": str(uuid.uuid4()).upper(),
        "PayloadVersion": 1,
    }
    data = plistlib.dumps(profile, fmt=plistlib.FMT_XML)
    return web.Response(
        body=data,
        headers={
            "Content-Type": "application/x-apple-aspen-config",
            "Content-Disposition": 'attachment; filename="pocketpad-CA.mobileconfig"',
            "Cache-Control": "no-store",
        },
    )


async def ca_cert(request: web.Request) -> web.StreamResponse:
    """Serve the mkcert root CA as PEM (Android / manual install)."""
    log.info("serving CA pem to %s", request.remote)
    ca_path = _load_ca_path(request)
    if not ca_path:
        raise web.HTTPNotFound(text="mkcert root CA not configured")
    return web.FileResponse(
        ca_path,
        headers={
            "Content-Type": "application/x-x509-ca-cert",
            "Content-Disposition": 'attachment; filename="pocketpad-rootCA.pem"',
            "Cache-Control": "no-store",
        },
    )


async def healthz(request: web.Request) -> web.StreamResponse:
    return web.json_response(
        {
            "ok": True,
            "app": "pocketpad",
            "version": __version__,
            "accessibility": accessibility_trusted(),
        }
    )


async def debug_events(request: web.Request) -> web.StreamResponse:
    return web.json_response(list(request.app["debug_events"]))


async def tap_click(request: web.Request) -> web.StreamResponse:
    """Inject a click and report whether it landed on an editable text field.

    Called with a synchronous XHR from the phone's pointerup handler so the
    subsequent focus() still runs inside the original user gesture.
    """
    config: Config = request.app["config"]
    if request.query.get("t") != config.token:
        raise web.HTTPUnauthorized(text="bad token")
    try:
        data = await request.json()
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    button = "right" if data.get("button") == "right" else "left"
    try:
        count = max(1, min(3, int(data.get("count", 1) or 1)))
    except (TypeError, ValueError):
        count = 1
    controller: InputController = request.app["controller"]
    pool: ThreadPoolExecutor = request.app["input_pool"]
    loop = asyncio.get_running_loop()

    def do_click() -> tuple[bool, str]:
        pos = cursor_position()
        hit_editable, hit_role, hit_pid = cursor_target()
        before = None
        if not hit_editable and not is_control_role(hit_role):
            before = focused_editable(hit_pid) if hit_pid is not None else focused_editable()
        controller.clear_axless_focus()
        controller.handle({"type": "click", "button": button, "count": count})
        if hit_editable:
            return True, "hit-editable"
        if is_control_role(hit_role):
            return False, f"control:{hit_role or 'unknown'}"
        deadline = time.monotonic() + 0.06
        while True:
            current = focused_editable(hit_pid) if hit_pid is not None else focused_editable()
            if current is not None:
                same = bool(before is not None and current[0] == before[0] and current[1] == before[1])
                if pos is not None and point_in_element(current[1], pos[0], pos[1], 6.0):
                    return True, "inside-focused" if same else "changed-focus"
                # Electron/xterm.js terminals keep focus on an off-screen helper
                # textarea, so there is no visible frame to test against. Allow
                # this only when the click hit a generic (non-text) element.
                if is_hidden_element(current[1]) and hit_role in (
                    None, "AXGroup", "AXImage", "AXStaticText", "AXUnknown",
                ):
                    return True, "hidden-helper"
                if not same:
                    return False, "focus-elsewhere"
                return False, "unchanged-outside"
            if time.monotonic() >= deadline:
                break
            time.sleep(0.004)
        # WeChat and similar Electron/native apps expose no AX text element at
        # all. Fall back to the cursor shape plus the bottom compose band of
        # the front window, then remember this AX-less input session.
        if (
            hit_role is None
            and pos is not None
            and cursor_is_ibeam()
            and point_in_front_window_bottom(pos[0], pos[1])
        ):
            controller.begin_axless_focus()
            return True, "axless-text-cursor"
        return False, "no-focus"

    # /tap itself decides whether a phone click landed on an input. Suppress
    # the async focus watcher so programmatic focus during navigation cannot
    # falsely open the phone input panel.
    request.app["focus_suppress_until"] = time.monotonic() + 0.45
    focus, reason = await loop.run_in_executor(pool, do_click)
    events = request.app["debug_events"]
    events.append({
        "t": round(time.time() % 10000, 2),
        "kind": "click",
        "button": button,
        "count": count,
        "sync": True,
        "focus": bool(focus),
        "reason": reason,
    })
    return web.json_response({"ok": True, "focus": bool(focus)})


async def upload_image(request: web.Request) -> web.StreamResponse:
    """Accept one image from the phone and paste it into the focused Mac input."""
    config: Config = request.app["config"]
    if request.query.get("t") != config.token:
        raise web.HTTPUnauthorized(text="bad token")
    ctype = (request.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
    if not ctype.startswith("image/"):
        raise web.HTTPUnsupportedMediaType(text="image content-type required")
    length = request.content_length
    if length is not None and length > MAX_IMAGE_BYTES:
        raise web.HTTPRequestEntityTooLarge(
            max_size=MAX_IMAGE_BYTES, actual_size=length, text="image too large"
        )
    data = await request.read()
    if not data:
        raise web.HTTPBadRequest(text="empty image")
    if len(data) > MAX_IMAGE_BYTES:
        raise web.HTTPRequestEntityTooLarge(
            max_size=MAX_IMAGE_BYTES, actual_size=len(data), text="image too large"
        )
    suffix = mimetypes.guess_extension(ctype) or ".img"
    tmpdir = Path(tempfile.mkdtemp(prefix="pocketpad-upload-"))
    src = tmpdir / ("phone-image" + suffix)
    src.write_bytes(data)
    controller: InputController = request.app["controller"]
    pool: ThreadPoolExecutor = request.app["input_pool"]
    loop = asyncio.get_running_loop()

    def do_paste() -> dict:
        try:
            return controller.paste_image_file(src)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    result = await loop.run_in_executor(pool, do_paste)
    events = request.app["debug_events"]
    events.append({
        "t": round(time.time() % 10000, 2),
        "kind": "image",
        "bytes": len(data),
        "type": ctype,
        "ok": bool(result.get("ok")),
    })
    log.info(
        "image upload from %s: %d bytes %s -> %s",
        request.remote, len(data), ctype, result.get("ok"),
    )
    return web.json_response(result, status=200 if result.get("ok") else 400)


async def upload_file(request: web.Request) -> web.StreamResponse:
    """Accept any file from the phone, keep it on the Mac, and paste it as an attachment."""
    config: Config = request.app["config"]
    if request.query.get("t") != config.token:
        raise web.HTTPUnauthorized(text="bad token")
    length = request.content_length
    if length is not None and length > MAX_FILE_BYTES:
        raise web.HTTPRequestEntityTooLarge(
            max_size=MAX_FILE_BYTES, actual_size=length, text="file too large"
        )
    data = await request.read()
    if not data:
        raise web.HTTPBadRequest(text="empty file")
    if len(data) > MAX_FILE_BYTES:
        raise web.HTTPRequestEntityTooLarge(
            max_size=MAX_FILE_BYTES, actual_size=len(data), text="file too large"
        )
    filename = request.query.get("name", "")
    tmpdir = Path(tempfile.mkdtemp(prefix="pocketpad-upload-"))
    src = tmpdir / "upload.bin"
    src.write_bytes(data)
    controller: InputController = request.app["controller"]
    pool: ThreadPoolExecutor = request.app["input_pool"]
    loop = asyncio.get_running_loop()

    def do_paste() -> dict:
        try:
            return controller.paste_file(src, filename)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    result = await loop.run_in_executor(pool, do_paste)
    events = request.app["debug_events"]
    events.append({
        "t": round(time.time() % 10000, 2),
        "kind": "file",
        "name": result.get("name") or filename,
        "bytes": len(data),
        "type": request.headers.get("Content-Type", ""),
        "ok": bool(result.get("ok")),
    })
    log.info(
        "file upload from %s: %s (%d bytes) -> %s",
        request.remote, result.get("name") or filename, len(data), result.get("ok"),
    )
    return web.json_response(result, status=200 if result.get("ok") else 400)


async def websocket(request: web.Request) -> web.StreamResponse:
    config: Config = request.app["config"]
    if request.query.get("t") != config.token:
        raise web.HTTPUnauthorized(text="bad token")

    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024)
    await ws.prepare(request)
    clients = request.app["ws_clients"]
    clients.add(ws)
    controller: InputController = request.app["controller"]
    pool: ThreadPoolExecutor = request.app["input_pool"]
    loop = asyncio.get_running_loop()
    log.info("phone connected from %s", request.remote)
    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except (ValueError, TypeError):
                continue
            if not isinstance(data, dict):
                continue
            kind = data.get("type")
            if kind == "ping":
                await ws.send_json({"type": "pong", "t": data.get("t")})
                continue
            if kind == "live_pull":
                request.app["live_clients"].add(ws)
                request.app["last_live_state"] = None
                state = await loop.run_in_executor(pool, controller.live_pull)
                if not ws.closed:
                    await ws.send_json(
                        {"type": "live_state", "reply": data.get("id"), **state}
                    )
                continue
            if kind == "live_watch":
                request.app["live_clients"].add(ws)
                request.app["last_live_state"] = None
                continue
            if kind == "clear_attachments":
                result = await loop.run_in_executor(
                    pool, controller.clear_live_attachments
                )
                request.app["debug_events"].append({
                    "t": round(time.time() % 10000, 2),
                    "kind": "clear_attachments",
                    "ok": bool(result.get("ok")),
                    "cleared": bool(result.get("cleared")),
                })
                if not ws.closed:
                    await ws.send_json({
                        "type": "clear_attachments_result",
                        "reply": data.get("id"),
                        **result,
                    })
                continue
            if kind == "live_end":
                request.app["live_clients"].discard(ws)
            if kind in ("click", "gesture", "zoom", "debug", "key", "paste"):
                # Continuous swipe progress updates would flood the debug ring.
                if not (kind == "gesture" and data.get("phase") == "changed"):
                    events = request.app["debug_events"]
                    events.append({"t": round(time.time() % 10000, 2), "kind": kind, **{k: v for k, v in data.items() if k != "type"}})
            if kind == "paste":
                text = data.get("text", "")
                if not isinstance(text, str) or not text or len(text) > MAX_TEXT:
                    continue
            if kind in ("live_text", "live_commit"):
                text = data.get("text", "")
                if not isinstance(text, str) or len(text) > MAX_TEXT:
                    continue
            await loop.run_in_executor(pool, controller.handle, data)
    finally:
        clients.discard(ws)
        request.app["live_clients"].discard(ws)
        await loop.run_in_executor(pool, controller.release_all)
        log.info("phone disconnected")
    return ws


async def _start_site(
    runner: web.AppRunner,
    host: str,
    port: int,
    ssl_context: ssl.SSLContext | None,
    tries: int = 20,
) -> tuple[int, web.TCPSite]:
    last_err: OSError | None = None
    for offset in range(tries):
        candidate = port + offset
        site = web.TCPSite(runner, host, candidate, ssl_context=ssl_context)
        try:
            await site.start()
            return candidate, site
        except OSError as err:
            last_err = err
            continue
    raise RuntimeError(f"no free port near {port}: {last_err}")


def _print_banner(
    config: Config,
    cert_info: dict,
    https_port: int | None,
    http_port: int | None,
) -> None:
    token = config.token
    ips = local_ipv4_addresses() or ["<电脑的局域网IP>"]
    lines: list[str] = [""]
    primary_url: str | None = None
    if https_port:
        primary_url = f"https://{ips[0]}:{https_port}/?t={token}"
    elif http_port:
        primary_url = f"http://{ips[0]}:{http_port}/?t={token}"

    lines.append("  pocketpad 已启动")
    lines.append("")
    is_mkcert = cert_info.get("mode") == "mkcert"
    ca_url = f"http://{ips[0]}:{http_port}/ca.mobileconfig" if (is_mkcert and http_port) else None
    if ca_url:
        ca_pem = ca_url.replace("/ca.mobileconfig", "/ca.pem")
        lines.append("  ① 首次使用：先安装根证书（只需一次；按手机系统选择）")
        lines.append("     iPhone：用相机扫下面的二维码 → 允许下载描述文件 → 设置→已下载描述文件")
        lines.append("       （或 通用→VPN与设备管理）安装 pocketpad Root CA →")
        lines.append("       设置 → 通用 → 关于本机 → 证书信任设置 → 打开 pocketpad Root CA 开关")
        lines.append("     Android：用手机浏览器打开下面的 ca.pem 地址下载，再到")
        lines.append("       设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书 导入（路径因机型而异）")
        lines.append("")
        try:
            from .qrterm import render_terminal_qr

            lines.extend("  " + ln for ln in render_terminal_qr(ca_url).splitlines())
        except Exception as err:
            lines.append(f"  (二维码生成失败: {err})")
        lines.append("")
        lines.append(f"     二维码地址（iPhone 描述文件）: {ca_url}")
        lines.append(f"     Android 证书地址: {ca_pem}")
        lines.append("")
        lines.append("  ② 然后扫下面的二维码打开触控板（或把它添加到主屏幕）：")
    else:
        lines.append("  用手机相机或浏览器扫码打开下面的二维码，或直接打开地址：")
    lines.append("")
    if primary_url:
        try:
            from .qrterm import render_terminal_qr

            lines.extend("  " + ln for ln in render_terminal_qr(primary_url).splitlines())
        except Exception as err:  # QR is a convenience; never block startup
            lines.append(f"  (二维码生成失败: {err})")
        lines.append("")
    if https_port:
        for ip in ips:
            lines.append(f"    [推荐·语音与PWA]  https://{ip}:{https_port}/?t={token}")
    if http_port:
        for ip in ips:
            lines.append(f"    [纯HTTP·仅触控/键盘] http://{ip}:{http_port}/?t={token}")
    lines.append("")
    lines.append(f"  配对令牌: {token}")
    if is_mkcert:
        ca = cert_info.get("ca") or "rootCA.pem"
        lines.append(f"  证书: mkcert（根证书在 {ca}）")
        if not ca_url:
            lines.append(
                "  首次使用: 按上面的平台说明安装并信任根证书"
                "（iPhone：描述文件；Android：导入 ca.pem）"
            )
    else:
        lines.append(
            "  证书: 自签名（首次打开在证书警告页点“继续访问”：iPhone Safari「显示详细信息→访问此网站」，"
            "Android Chrome「高级→继续前往」；语音听写或PWA建议使用可信证书，"
            "执行 `brew install mkcert` 后重启本服务即可自动切换）"
        )
    if accessibility_trusted():
        lines.append("  辅助功能权限: 已授予 ✓")
    else:
        lines.append("  ⚠️ 辅助功能权限未授予：到 系统设置 → 隐私与安全性 → 辅助功能，")
        lines.append(
            "     把运行本命令的应用（Terminal / iTerm / Orca / Python）勾选上，否则鼠标键盘不会动。"
        )
    lines.append("  按 Ctrl+C 停止。")
    lines.append("")
    print("\n".join(lines), flush=True)


class ServerRuntime:
    """A running pocketpad server, shared by the CLI and the menu-bar app."""

    def __init__(
        self,
        config: Config,
        cert_info: dict,
        controller: InputController,
        app: web.Application,
        runner: web.AppRunner,
        https_port: int | None,
        http_port: int | None,
    ) -> None:
        self.config = config
        self.cert_info = cert_info
        self.controller = controller
        self.app = app
        self.runner = runner
        self.https_port = https_port
        self.http_port = http_port
        self.ips = local_ipv4_addresses()
        self._stop_event = asyncio.Event()
        self._cleaned = False

    @property
    def hosts(self) -> list[str]:
        return self.ips or ["127.0.0.1"]

    def _url(self, scheme: str, port: int) -> str:
        return f"{scheme}://{self.hosts[0]}:{port}/?t={self.config.token}"

    @property
    def primary_url(self) -> str | None:
        if self.https_port is not None:
            return self._url("https", self.https_port)
        if self.http_port is not None:
            return self._url("http", self.http_port)
        return None

    @property
    def urls(self) -> list[str]:
        out: list[str] = []
        if self.https_port is not None:
            out.extend(f"https://{ip}:{self.https_port}/?t={self.config.token}" for ip in self.hosts)
        if self.http_port is not None:
            out.extend(f"http://{ip}:{self.http_port}/?t={self.config.token}" for ip in self.hosts)
        return out

    @property
    def ca_download_url(self) -> str | None:
        ca = self.cert_info.get("ca")
        if self.cert_info.get("mode") != "mkcert" or ca is None:
            return None
        if self.http_port is not None:
            return f"http://{self.hosts[0]}:{self.http_port}/ca.mobileconfig"
        if self.https_port is not None:
            return f"https://{self.hosts[0]}:{self.https_port}/ca.mobileconfig"
        return None

    @property
    def ca_pem_url(self) -> str | None:
        if self.ca_download_url is None:
            return None
        if self.http_port is not None:
            return f"http://{self.hosts[0]}:{self.http_port}/ca.pem"
        return f"https://{self.hosts[0]}:{self.https_port}/ca.pem"

    @property
    def ca_path(self) -> str | None:
        return self.cert_info.get("ca")

    def request_stop(self) -> None:
        self._stop_event.set()

    async def wait(self) -> None:
        await self._stop_event.wait()

    async def cleanup(self) -> None:
        if self._cleaned:
            return
        self._cleaned = True
        self._stop_event.set()
        await self.runner.cleanup()


async def start_server(config: Config) -> ServerRuntime:
    """Start listening and return a handle; caller must await runtime.cleanup()."""
    cert_info = ensure_cert(config, force=config.regenerate_cert)
    controller = InputController()
    app = make_app(config, controller)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    https_port: int | None = None
    http_port: int | None = None
    try:
        if config.https_enabled:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ctx.load_cert_chain(str(cert_info["cert"]), str(cert_info["key"]))
            https_port, _ = await _start_site(
                runner, config.bind_host, config.https_port, ctx
            )
        if config.http_enabled:
            http_port, _ = await _start_site(
                runner, config.bind_host, config.http_port, None
            )
    except BaseException:
        await runner.cleanup()
        raise
    return ServerRuntime(
        config, cert_info, controller, app, runner, https_port, http_port
    )


async def run(config: Config) -> None:
    runtime = await start_server(config)
    _print_banner(config, runtime.cert_info, runtime.https_port, runtime.http_port)
    try:
        await runtime.wait()
    finally:
        await runtime.cleanup()
