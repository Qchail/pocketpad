"""macOS menu-bar wrapper for pocketpad.

The existing HTTPS/WebSocket server runs in a background thread with its own
asyncio loop. AppKit owns the main thread: status-bar menu, pairing QR window,
accessibility prompt and clean shutdown.
"""

from __future__ import annotations

import asyncio
import logging
import sys
import threading
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

import objc
from AppKit import (
    NSAlert,
    NSAlertFirstButtonReturn,
    NSAlertSecondButtonReturn,
    NSApp,
    NSApplication,
    NSApplicationActivationPolicyAccessory,
    NSBackingStoreBuffered,
    NSBezelStyleRounded,
    NSBezierPath,
    NSButton,
    NSColor,
    NSFont,
    NSImage,
    NSImageSymbolConfiguration,
    NSMakeRect,
    NSMenu,
    NSMenuItem,
    NSObject,
    NSPasteboard,
    NSPasteboardTypeString,
    NSSegmentStyleRounded,
    NSSegmentSwitchTrackingSelectOne,
    NSSegmentedControl,
    NSStatusBar,
    NSTextAlignmentCenter,
    NSTextAlignmentLeft,
    NSTextField,
    NSTimer,
    NSURL,
    NSVariableStatusItemLength,
    NSView,
    NSWindow,
    NSWindowStyleMaskClosable,
    NSWindowStyleMaskMiniaturizable,
    NSWindowStyleMaskTitled,
    NSWorkspace,
)
from ApplicationServices import (
    AXIsProcessTrustedWithOptions,
    kAXTrustedCheckOptionPrompt,
)
import segno

from .config import Config
from .input_control import accessibility_trusted
from .server import ServerRuntime, start_server

log = logging.getLogger("pocketpad.app")

WINDOW_WIDTH = 440
WINDOW_HEIGHT = 680


class ServerRunner:
    """Own the asyncio server loop in a daemon thread."""

    def __init__(self, config: Config) -> None:
        self.config = config
        self.runtime: ServerRuntime | None = None
        self.error: BaseException | None = None
        self.loop: asyncio.AbstractEventLoop | None = None
        self._stop_requested = False
        self._started = threading.Event()
        self._thread = threading.Thread(
            target=self._thread_main, name="pocketpad-server", daemon=True
        )

    def start(self) -> None:
        self._thread.start()

    def _thread_main(self) -> None:
        loop = asyncio.new_event_loop()
        self.loop = loop
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(self._serve())
        except BaseException as exc:  # noqa: BLE001 - surface to AppKit alert
            self.error = exc
            log.exception("pocketpad server failed")
        finally:
            self._started.set()
            try:
                loop.run_until_complete(loop.shutdown_asyncgens())
            except Exception:
                pass
            loop.close()

    async def _serve(self) -> None:
        runtime: ServerRuntime | None = None
        try:
            runtime = await start_server(self.config)
            self.runtime = runtime
            if self._stop_requested:
                runtime.request_stop()
            await runtime.wait()
        finally:
            if runtime is not None:
                await runtime.cleanup()

    def stop(self, timeout: float = 8.0) -> None:
        self._stop_requested = True
        loop = self.loop
        if loop is not None and not loop.is_closed():
            def _signal_stop() -> None:
                if self.runtime is not None:
                    self.runtime.request_stop()

            try:
                loop.call_soon_threadsafe(_signal_stop)
            except RuntimeError:
                pass
        self._thread.join(timeout=timeout)


class QRCodeView(NSView):
    """Draw a vector QR code, kept crisp on Retina displays."""

    def initWithFrame_url_(self, frame, url: str):
        self = objc.super(QRCodeView, self).initWithFrame_(frame)
        if self is None:
            return None
        self._matrix: list[list[int]] = []
        self._set_url(url)
        return self

    @objc.python_method
    def _set_url(self, url: str) -> None:
        if not url:
            self._matrix = []
            return
        qr = segno.make_qr(url, error="m", boost_error=False)
        self._matrix = [list(row) for row in qr.matrix]

    def setURL_(self, url: str) -> None:
        self._set_url(url)
        self.setNeedsDisplay_(True)

    def isOpaque(self) -> bool:
        return False

    def drawRect_(self, dirty_rect) -> None:
        bounds = self.bounds()
        radius = 18.0
        background = NSBezierPath.bezierPathWithRoundedRect_xRadius_yRadius_(
            bounds, radius, radius
        )
        NSColor.whiteColor().setFill()
        background.fill()

        if not self._matrix:
            return
        n = len(self._matrix) + 8  # 4-module quiet zone on each side
        side = min(bounds.size.width, bounds.size.height)
        module = side / n
        ox = bounds.origin.x + (bounds.size.width - side) / 2.0
        oy = bounds.origin.y + (bounds.size.height - side) / 2.0
        NSColor.blackColor().setFill()
        dim = len(self._matrix)
        for row_idx, row in enumerate(self._matrix):
            for col_idx, value in enumerate(row):
                if not value:
                    continue
                col = col_idx + 4
                row_from_bottom = dim - 1 - row_idx + 4
                rect = NSMakeRect(
                    ox + col * module,
                    oy + row_from_bottom * module,
                    module + 0.3,
                    module + 0.3,
                )
                NSBezierPath.fillRect_(rect)


class PocketpadController(NSObject):
    """AppKit delegate + menu-bar controller."""

    def initWithConfig_(self, config: Config):
        self = objc.super(PocketpadController, self).init()
        if self is None:
            return None
        self._config = config
        self._runner = ServerRunner(config)
        self._status_item = None
        self._menu = None
        self._window = None
        self._qr_view = None
        self._url_field = None
        self._title_label = None
        self._subtitle_label = None
        self._mode_control = None
        self._platform_control = None
        self._mode = 0
        self._platform = 0
        self._permission_button = None
        self._hint_labels = []
        self._feedback_label = None
        self._timer = None
        self._permission_timer = None
        self._last_permission_state: bool | None = None
        self._error_alert_shown = False
        self._log_path = config.state_dir / "pocketpad.log"
        return self

    # ------------------------------------------------------------------ app lifecycle

    def applicationDidFinishLaunching_(self, notification) -> None:
        self._setup_status_item()
        self._runner.start()
        self._timer = NSTimer.scheduledTimerWithTimeInterval_target_selector_userInfo_repeats_(
            0.15, self, "pollServer:", None, True
        )
        self._permission_timer = NSTimer.scheduledTimerWithTimeInterval_target_selector_userInfo_repeats_(
            1.0, self, "pollPermission:", None, True
        )

    def applicationWillTerminate_(self, notification) -> None:
        for attr in ("_timer", "_permission_timer"):
            timer = getattr(self, attr)
            if timer is not None:
                timer.invalidate()
                setattr(self, attr, None)
        self._runner.stop()

    def applicationDidBecomeActive_(self, notification) -> None:
        self._check_permission_change()

    def applicationShouldHandleReopen_hasVisibleWindows_(self, sender, has_visible_windows) -> bool:
        self.showOpenQR_(None)
        return True

    def applicationShouldTerminateAfterLastWindowClosed_(self, sender) -> bool:
        return False

    def applicationSupportsSecureRestorableState_(self, app) -> bool:
        return True

    # ------------------------------------------------------------------ status bar

    @objc.python_method
    def _setup_status_item(self) -> None:
        self._status_item = NSStatusBar.systemStatusBar().statusItemWithLength_(
            NSVariableStatusItemLength
        )
        self._menu = NSMenu.alloc().init()
        self._menu.setAutoenablesItems_(False)
        self._menu.setDelegate_(self)
        self._status_item.setMenu_(self._menu)
        self._update_status_item()
        self.menuNeedsUpdate_(self._menu)

    @objc.python_method
    def _update_status_item(self) -> None:
        item = self._status_item
        if item is None:
            return
        button = item.button()
        runtime = self._runner.runtime
        err = self._runner.error
        if err is not None:
            symbol = "exclamationmark.triangle"
            tip = f"pocketpad 启动失败：{err}"
        elif runtime is not None:
            symbol = "dot.radiowaves.left.and.right"
            tip = "pocketpad 运行中"
        else:
            symbol = "dot.radiowaves.left.and.right"
            tip = "pocketpad 正在启动…"
        image = NSImage.imageWithSystemSymbolName_accessibilityDescription_(
            symbol, "pocketpad"
        )
        if image is not None:
            config = NSImageSymbolConfiguration.configurationWithPointSize_weight_(
                16.0, 0.0
            )
            sized = image.imageWithSymbolConfiguration_(config)
            if sized is not None:
                image = sized
            image.setTemplate_(True)
            button.setImage_(image)
            button.setTitle_("")
        else:
            button.setTitle_("PP")
        button.setToolTip_(tip)

    # ------------------------------------------------------------------ menu

    def menuNeedsUpdate_(self, menu) -> None:
        if menu is None:
            return
        menu.removeAllItems()
        runtime = self._runner.runtime
        err = self._runner.error

        def add_item(title: str, action: str | None = None, enabled: bool = True):
            item = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
                title, action, ""
            )
            if action is not None:
                item.setTarget_(self)
            item.setEnabled_(bool(enabled))
            menu.addItem_(item)
            return item

        if runtime is None:
            if err is not None:
                add_item("pocketpad 启动失败 — 查看错误…", "showStartupError:")
            else:
                add_item("pocketpad 正在启动…", enabled=False)
            menu.addItem_(NSMenuItem.separatorItem())
        else:
            if runtime.ca_download_url:
                add_item("安装根证书二维码…", "showCAQR:")
            add_item("显示配对二维码…", "showOpenQR:")
            add_item(
                "复制手机访问地址",
                "menuCopyURL:",
                enabled=bool(runtime.primary_url),
            )
            if runtime.ca_download_url:
                add_item("复制 iPhone 根证书地址", "menuCopyCA:")
                add_item("复制 Android 根证书地址", "menuCopyCAPem:")
            menu.addItem_(NSMenuItem.separatorItem())

        if accessibility_trusted():
            add_item("辅助功能权限：已授予 ✓", "authorizeAccessibility:")
        else:
            add_item("辅助功能权限未授予 — 点击授权…", "authorizeAccessibility:")

        add_item("打开配置与日志文件夹", "openConfigFolder:")

        if runtime is not None:
            menu.addItem_(NSMenuItem.separatorItem())
            add_item("重新生成配对令牌…", "regenerateToken:")

        menu.addItem_(NSMenuItem.separatorItem())
        add_item("退出 pocketpad", "quitApp:")

    # ------------------------------------------------------------------ startup polling

    def pollServer_(self, timer) -> None:
        if self._runner.runtime is not None:
            if self._timer is not None:
                self._timer.invalidate()
                self._timer = None
            self._update_status_item()
            self.menuNeedsUpdate_(self._menu)
            self.showQR_(None)
            return
        if self._runner.error is not None:
            if self._timer is not None:
                self._timer.invalidate()
                self._timer = None
            self._update_status_item()
            self.menuNeedsUpdate_(self._menu)
            if not self._error_alert_shown:
                self._error_alert_shown = True
                self.showStartupError_(None)

    def pollPermission_(self, timer) -> None:
        self._check_permission_change()

    @objc.python_method
    def _check_permission_change(self) -> None:
        self._update_permission_ui(force=False)

    @objc.python_method
    def _update_permission_ui(self, force: bool = True) -> None:
        trusted = accessibility_trusted()
        changed = trusted != self._last_permission_state
        self._last_permission_state = trusted
        if self._permission_button is None:
            return
        if not changed and not force:
            return
        if trusted:
            self._permission_button.setTitle_("辅助功能权限：已授予 ✓")
        else:
            self._permission_button.setTitle_("辅助功能权限未授予 · 点击授权")

    def showStartupError_(self, sender) -> None:
        alert = NSAlert.alloc().init()
        alert.setMessageText_("pocketpad 无法启动服务")
        err = self._runner.error
        text = f"{err}\n\n详细日志：{self._log_path}"
        alert.setInformativeText_(text)
        alert.addButtonWithTitle_("好")
        alert.addButtonWithTitle_("打开日志文件夹")
        self._activate_app()
        if alert.runModal() == NSAlertSecondButtonReturn:
            self.openConfigFolder_(None)

    # ------------------------------------------------------------------ pairing window

    @objc.python_method
    def _build_window(self) -> None:
        style = (
            NSWindowStyleMaskTitled
            | NSWindowStyleMaskClosable
            | NSWindowStyleMaskMiniaturizable
        )
        window = (
            NSWindow.alloc()
            .initWithContentRect_styleMask_backing_defer_(
                NSMakeRect(0, 0, WINDOW_WIDTH, WINDOW_HEIGHT),
                style,
                NSBackingStoreBuffered,
                False,
            )
        )
        window.setTitle_("pocketpad 配对")
        window.setReleasedWhenClosed_(False)
        window.center()
        content = NSView.alloc().initWithFrame_(
            NSMakeRect(0, 0, WINDOW_WIDTH, WINDOW_HEIGHT)
        )

        title = NSTextField.labelWithString_("在手机上打开 pocketpad")
        title.setFrame_(NSMakeRect(20, 634, WINDOW_WIDTH - 40, 26))
        title.setFont_(NSFont.boldSystemFontOfSize_(19))
        title.setAlignment_(NSTextAlignmentCenter)
        title.setTextColor_(NSColor.labelColor())
        content.addSubview_(title)
        self._title_label = title

        mode_control = NSSegmentedControl.alloc().initWithFrame_(
            NSMakeRect(70, 596, 300, 28)
        )
        mode_control.setSegmentCount_(2)
        mode_control.setLabel_forSegment_("安装根证书", 0)
        mode_control.setLabel_forSegment_("打开 pocketpad", 1)
        mode_control.setWidth_forSegment_(150.0, 0)
        mode_control.setWidth_forSegment_(150.0, 1)
        mode_control.setSelectedSegment_(0)
        mode_control.setTrackingMode_(NSSegmentSwitchTrackingSelectOne)
        mode_control.setSegmentStyle_(NSSegmentStyleRounded)
        mode_control.setTarget_(self)
        mode_control.setAction_("switchMode:")
        content.addSubview_(mode_control)
        self._mode_control = mode_control

        subtitle = NSTextField.labelWithString_(
            "用手机相机扫描二维码，或复制下方地址到浏览器"
        )
        subtitle.setFrame_(NSMakeRect(20, 572, WINDOW_WIDTH - 40, 18))
        subtitle.setFont_(NSFont.systemFontOfSize_(12))
        subtitle.setAlignment_(NSTextAlignmentCenter)
        subtitle.setTextColor_(NSColor.secondaryLabelColor())
        content.addSubview_(subtitle)
        self._subtitle_label = subtitle

        platform_control = NSSegmentedControl.alloc().initWithFrame_(
            NSMakeRect(120, 540, 200, 26)
        )
        platform_control.setSegmentCount_(2)
        platform_control.setLabel_forSegment_("iPhone", 0)
        platform_control.setLabel_forSegment_("Android", 1)
        platform_control.setWidth_forSegment_(100.0, 0)
        platform_control.setWidth_forSegment_(100.0, 1)
        platform_control.setSelectedSegment_(0)
        platform_control.setTrackingMode_(NSSegmentSwitchTrackingSelectOne)
        platform_control.setSegmentStyle_(NSSegmentStyleRounded)
        platform_control.setTarget_(self)
        platform_control.setAction_("switchPlatform:")
        content.addSubview_(platform_control)
        self._platform_control = platform_control

        self._qr_view = QRCodeView.alloc().initWithFrame_url_(
            NSMakeRect(80, 246, 280, 280), ""
        )
        if self._qr_view is not None:
            content.addSubview_(self._qr_view)

        self._url_field = NSTextField.alloc().initWithFrame_(
            NSMakeRect(40, 206, WINDOW_WIDTH - 80, 24)
        )
        self._url_field.setEditable_(False)
        self._url_field.setSelectable_(True)
        self._url_field.setBezeled_(True)
        self._url_field.setBezelStyle_(NSBezelStyleRounded)
        self._url_field.setDrawsBackground_(True)
        self._url_field.setBackgroundColor_(NSColor.textBackgroundColor())
        self._url_field.setTextColor_(NSColor.textColor())
        self._url_field.setFont_(NSFont.monospacedSystemFontOfSize_weight_(11.0, 0.0))
        self._url_field.setAlignment_(NSTextAlignmentCenter)
        content.addSubview_(self._url_field)

        self._feedback_label = NSTextField.labelWithString_("")
        self._feedback_label.setFrame_(NSMakeRect(40, 180, WINDOW_WIDTH - 80, 16))
        self._feedback_label.setFont_(NSFont.systemFontOfSize_(11))
        self._feedback_label.setAlignment_(NSTextAlignmentCenter)
        self._feedback_label.setTextColor_(NSColor.secondaryLabelColor())
        content.addSubview_(self._feedback_label)

        self._hint_labels = []
        for index in range(4):
            label = NSTextField.labelWithString_("")
            label.setFrame_(
                NSMakeRect(42, 156 - index * 24, WINDOW_WIDTH - 84, 20)
            )
            label.setFont_(NSFont.systemFontOfSize_(12))
            label.setAlignment_(NSTextAlignmentLeft)
            label.setTextColor_(NSColor.labelColor())
            content.addSubview_(label)
            self._hint_labels.append(label)

        self._permission_button = NSButton.buttonWithTitle_target_action_(
            "检查辅助功能权限", self, "authorizeAccessibility:"
        )
        self._permission_button.setFrame_(
            NSMakeRect(40, 24, WINDOW_WIDTH - 80, 34)
        )
        self._permission_button.setBezelStyle_(NSBezelStyleRounded)
        content.addSubview_(self._permission_button)

        window.setContentView_(content)
        self._window = window

    @objc.python_method
    def _refresh_window(self) -> None:
        if self._window is None:
            return
        runtime = self._runner.runtime
        url = runtime.primary_url if runtime is not None else None
        ca_url = runtime.ca_download_url if runtime is not None else None
        ca_pem_url = runtime.ca_pem_url if runtime is not None else None
        if self._mode == 0 and ca_url:
            mode = 0
        else:
            mode = 1
            self._mode = 1
        if self._mode_control is not None:
            self._mode_control.setEnabled_forSegment_(bool(ca_url), 0)
            self._mode_control.setSelectedSegment_(mode)

        platform = self._platform
        if self._platform_control is not None:
            self._platform_control.setHidden_(mode != 0)
            self._platform_control.setSelectedSegment_(platform)

        if mode == 0:
            target_url = ca_pem_url if platform == 1 else ca_url
        else:
            target_url = url
        if target_url:
            self._url_field.setStringValue_(target_url)
        else:
            self._url_field.setStringValue_("服务正在启动…")
        self._qr_view.setURL_(target_url or "")

        if mode == 0:
            self._title_label.setStringValue_("安装 pocketpad 根证书")
            if platform == 1:
                self._subtitle_label.setStringValue_(
                    "用手机浏览器扫码，或打开下方地址下载 ca.pem"
                )
                steps = [
                    "① 扫码或打开下面的地址下载 ca.pem 证书",
                    "② 设置 → 安全 → 加密与凭据 → 安装证书",
                    "③ 选「CA 证书」→ 选中刚下载的 ca.pem",
                    "④ 装好后切到「打开 pocketpad」扫码访问",
                ]
            else:
                self._subtitle_label.setStringValue_(
                    "用 iPhone 相机扫码，在 Safari 中下载描述文件"
                )
                steps = [
                    "① 相机扫码 → 在 Safari 下载描述文件",
                    "② 设置 → 通用 → VPN 与设备管理 → 安装",
                    "③ 设置 → 通用 → 关于本机 → 证书信任设置",
                    "④ 开启 pocketpad Root CA 完全信任",
                ]
        else:
            self._title_label.setStringValue_("在手机上打开 pocketpad")
            self._subtitle_label.setStringValue_(
                "用手机相机扫描二维码，或复制下方地址到浏览器"
            )
            if ca_url:
                steps = [
                    "① 切到顶部「安装根证书」，按手机系统选择 iPhone / Android 扫码",
                    "② 按提示安装根证书并在系统里完全信任",
                    "③ 装好后切回这里，扫描上面的二维码访问",
                    "",
                ]
            else:
                steps = [
                    "在手机浏览器（Safari / Chrome）中打开上面的地址即可",
                    "语音听写与安装到主屏幕需要 HTTPS 和受信任的本地证书",
                    "",
                    "",
                ]
        for label, text in zip(self._hint_labels, steps):
            label.setStringValue_(text)
        self._update_permission_ui(force=True)

    def switchMode_(self, sender) -> None:
        self._mode = int(sender.selectedSegment())
        if self._feedback_label is not None:
            self._feedback_label.setStringValue_("")
        self._refresh_window()

    def switchPlatform_(self, sender) -> None:
        self._platform = int(sender.selectedSegment())
        if self._feedback_label is not None:
            self._feedback_label.setStringValue_("")
        self._refresh_window()

    def showCAQR_(self, sender) -> None:
        self._mode = 0
        self.showQR_(None)

    def showOpenQR_(self, sender) -> None:
        self._mode = 1
        self.showQR_(None)

    def showQR_(self, sender) -> None:
        if self._window is None:
            self._build_window()
        self._refresh_window()
        self._feedback_label.setStringValue_("")
        self._activate_app()
        self._window.makeKeyAndOrderFront_(None)

    # ------------------------------------------------------------------ actions

    @objc.python_method
    def _activate_app(self) -> None:
        try:
            NSApp.activateIgnoringOtherApps_(True)
        except Exception:
            pass

    @objc.python_method
    def _copy_to_pasteboard(self, text: str) -> None:
        pasteboard = NSPasteboard.generalPasteboard()
        pasteboard.clearContents()
        pasteboard.setString_forType_(text, NSPasteboardTypeString)

    @objc.python_method
    def _feedback(self, text: str) -> None:
        if self._feedback_label is not None:
            self._feedback_label.setStringValue_(text)

    def menuCopyURL_(self, sender) -> None:
        runtime = self._runner.runtime
        if runtime is not None and runtime.primary_url:
            self._copy_to_pasteboard(runtime.primary_url)

    def menuCopyCA_(self, sender) -> None:
        runtime = self._runner.runtime
        if runtime is not None and runtime.ca_download_url:
            self._copy_to_pasteboard(runtime.ca_download_url)

    def menuCopyCAPem_(self, sender) -> None:
        runtime = self._runner.runtime
        if runtime is not None and runtime.ca_pem_url:
            self._copy_to_pasteboard(runtime.ca_pem_url)

    def authorizeAccessibility_(self, sender) -> None:
        if accessibility_trusted():
            self._update_permission_ui(force=True)
            self._feedback("辅助功能权限已授予 ✓")
            return

        alert = NSAlert.alloc().init()
        alert.setMessageText_("需要辅助功能权限")
        alert.setInformativeText_(
            "pocketpad 需要辅助功能权限才能操作鼠标和键盘。\n"
            "请在 系统设置 → 隐私与安全性 → 辅助功能 中勾选 pocketpad，"
            "然后重新启动 pocketpad。"
        )
        alert.addButtonWithTitle_("打开系统设置")
        alert.addButtonWithTitle_("稍后")
        self._activate_app()
        response = alert.runModal()
        if response == NSAlertFirstButtonReturn:
            try:
                AXIsProcessTrustedWithOptions({kAXTrustedCheckOptionPrompt: True})
            except Exception:
                log.exception("failed to request accessibility prompt")
            try:
                url = NSURL.URLWithString_(
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
                )
                if url is not None:
                    NSWorkspace.sharedWorkspace().openURL_(url)
            except Exception:
                log.exception("failed to open accessibility settings")
        self._activate_app()
        self._update_permission_ui(force=True)

    def regenerateToken_(self, sender) -> None:
        runtime = self._runner.runtime
        if runtime is None:
            return
        alert = NSAlert.alloc().init()
        alert.setMessageText_("重新生成配对令牌？")
        alert.setInformativeText_(
            "旧二维码和旧链接会立即失效；已连接的手机在刷新或重连时需要重新扫码。"
        )
        alert.addButtonWithTitle_("重新生成")
        alert.addButtonWithTitle_("取消")
        self._activate_app()
        if alert.runModal() != NSAlertFirstButtonReturn:
            return
        runtime.config.regenerate_token()
        log.info("pairing token regenerated from menu bar")
        self._refresh_window()
        self._feedback("已生成新的配对令牌，请用手机重新扫码")
        if self._window is not None:
            self.showOpenQR_(None)

    def openConfigFolder_(self, sender) -> None:
        state_dir = Path(self._config.state_dir)
        state_dir.mkdir(parents=True, exist_ok=True)
        url = NSURL.fileURLWithPath_(str(state_dir))
        NSWorkspace.sharedWorkspace().openURL_(url)

    def quitApp_(self, sender) -> None:
        NSApp.terminate_(None)


def _configure_logging(config: Config) -> None:
    config.state_dir.mkdir(parents=True, exist_ok=True)
    root = logging.getLogger()
    if getattr(root, "_pocketpad_app_logging", False):
        return
    root.setLevel(logging.INFO)
    fmt = logging.Formatter(
        "%(asctime)s %(levelname)s %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    log_path = config.state_dir / "pocketpad.log"
    try:
        file_handler = RotatingFileHandler(
            log_path, maxBytes=1_500_000, backupCount=2, encoding="utf-8"
        )
        file_handler.setFormatter(fmt)
        root.addHandler(file_handler)
    except Exception:
        pass
    if sys.stderr is not None:
        stream_handler = logging.StreamHandler(sys.stderr)
        stream_handler.setFormatter(fmt)
        root.addHandler(stream_handler)
    setattr(root, "_pocketpad_app_logging", True)


def main() -> None:
    config = Config.load()
    _configure_logging(config)
    log.info("pocketpad menu-bar app starting")
    app = NSApplication.sharedApplication()
    app.setActivationPolicy_(NSApplicationActivationPolicyAccessory)
    controller = PocketpadController.alloc().initWithConfig_(config)
    app.setDelegate_(controller)
    app.run()


if __name__ == "__main__":
    main()
