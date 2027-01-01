"""macOS input control: mouse, scroll, keyboard and paste via Quartz CGEvent."""

from __future__ import annotations

import ctypes
import logging
import os
import plistlib
import re
import shutil
import subprocess
import threading
import time
import unicodedata
from collections import deque
from pathlib import Path

import ApplicationServices as AX
import Quartz

from .paths import is_frozen, resource_path

log = logging.getLogger("pocketpad")

_HELPER_SRC = Path(__file__).with_name("dockswipe_helper.m")
# Development compiles into the source tree; a frozen .app ships a prebuilt
# binary under Contents/Frameworks/pocketpad/dockswipe_helper.
_HELPER_BIN = (
    resource_path("pocketpad", "dockswipe_helper")
    if is_frozen()
    else Path(__file__).with_name(".dockswipe_helper")
)
_helper_lock = threading.Lock()

# Attachment placeholders exposed in AXValue by Electron/tiptap editors.
_ATTACHMENT_TOKEN_RE = re.compile(
    r"(?:(?:图片|images?)\s*#\d+|(?:文件|files?)\s*[：:][^\n]*)",
    re.IGNORECASE,
)


def _ensure_dock_swipe_helper() -> Path | None:
    """Return the bundled helper, or compile it in a source checkout."""
    with _helper_lock:
        try:
            if is_frozen():
                if _HELPER_BIN.exists():
                    return _HELPER_BIN
                log.warning("bundled dockswipe helper missing: %s", _HELPER_BIN)
                return None
            if (
                _HELPER_BIN.exists()
                and _HELPER_BIN.stat().st_mtime >= _HELPER_SRC.stat().st_mtime
            ):
                return _HELPER_BIN
            clang = shutil.which("clang") or "/usr/bin/clang"
            tmp = _HELPER_BIN.with_name(_HELPER_BIN.name + ".tmp")
            res = subprocess.run(
                [
                    clang, "-O2", "-fobjc-arc",
                    "-framework", "Foundation",
                    "-framework", "ApplicationServices",
                    "-framework", "CoreGraphics",
                    "-o", str(tmp), str(_HELPER_SRC),
                ],
                capture_output=True,
                text=True,
                timeout=60,
            )
            if res.returncode != 0:
                log.warning("dockswipe helper build failed: %s", res.stderr.strip())
                try:
                    tmp.unlink()
                except OSError:
                    pass
                return None
            tmp.replace(_HELPER_BIN)
            return _HELPER_BIN
        except Exception as exc:
            log.warning("dockswipe helper unavailable: %s", exc)
            return None

KEY_CODES = {
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
    "f9": 101, "f10": 109, "f11": 103, "f12": 111,
}

MODIFIER_FLAGS = {
    "cmd": Quartz.kCGEventFlagMaskCommand,
    "command": Quartz.kCGEventFlagMaskCommand,
    "shift": Quartz.kCGEventFlagMaskShift,
    "alt": Quartz.kCGEventFlagMaskAlternate,
    "option": Quartz.kCGEventFlagMaskAlternate,
    "ctrl": Quartz.kCGEventFlagMaskControl,
    "control": Quartz.kCGEventFlagMaskControl,
}

# Virtual keycodes for the modifier keys themselves.
MODIFIER_KEYCODES = {
    "cmd": 55,
    "command": 55,
    "shift": 56,
    "alt": 58,
    "option": 58,
    "ctrl": 59,
    "control": 59,
}
_MODIFIER_UP_CODES = (55, 56, 58, 59, 63)

_CLICK_DOWN = (Quartz.kCGEventLeftMouseDown, Quartz.kCGEventRightMouseDown)
_CLICK_UP = (Quartz.kCGEventLeftMouseUp, Quartz.kCGEventRightMouseUp)

_screen_zoom_pref_at = 0.0
_screen_zoom_pref = False


def _screen_zoom_gesture_enabled() -> bool:
    """Check whether macOS Zoom listens for native pinch/NX_ZOOM gestures."""
    global _screen_zoom_pref_at, _screen_zoom_pref
    now = time.monotonic()
    if now - _screen_zoom_pref_at < 2.0:
        return _screen_zoom_pref
    _screen_zoom_pref_at = now
    try:
        res = subprocess.run(
            ["defaults", "read", "com.apple.universalaccess", "closeViewScrollWheelToggle"],
            capture_output=True,
            text=True,
            timeout=1,
        )
        _screen_zoom_pref = res.returncode == 0 and res.stdout.strip() in (
            "1", "true", "TRUE", "YES"
        )
    except Exception:
        _screen_zoom_pref = False
    return _screen_zoom_pref


class _CGPoint(ctypes.Structure):
    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]


class _AccessibilityZoom:
    """Read/pan the macOS Accessibility Zoom viewport (SkyLight private API)."""

    _ready: bool | None = None
    _cid: int = 0

    @classmethod
    def _init(cls) -> bool:
        if cls._ready is not None:
            return cls._ready
        cls._ready = False
        try:
            sky = ctypes.CDLL(
                "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
            )
            sky.CGSMainConnectionID.restype = ctypes.c_uint32
            cls._cid = int(sky.CGSMainConnectionID())
            get = sky.SLSGetZoomParametersForDisplay
            get.argtypes = [
                ctypes.c_uint32,
                ctypes.c_uint32,
                ctypes.POINTER(_CGPoint),
                ctypes.POINTER(ctypes.c_double),
                ctypes.POINTER(ctypes.c_uint8),
            ]
            get.restype = ctypes.c_int
            set_ = sky.SLSSetZoomParametersForDisplay
            set_.argtypes = [
                ctypes.c_uint32,
                ctypes.c_uint32,
                ctypes.POINTER(_CGPoint),
                ctypes.c_uint32,
                ctypes.c_uint32,
                ctypes.c_double,
                ctypes.c_double,
            ]
            set_.restype = ctypes.c_int
            cls._sky = sky
            cls._ready = True
        except Exception:
            cls._ready = False
        return cls._ready

    @classmethod
    def display_at(cls, x: float, y: float) -> tuple[int, float, float, float, float] | None:
        try:
            err, ids, _count = Quartz.CGGetActiveDisplayList(16, None, None)
            if err:
                return None
            for did in ids:
                b = Quartz.CGDisplayBounds(did)
                bx, by = float(b.origin.x), float(b.origin.y)
                bw, bh = float(b.size.width), float(b.size.height)
                if bx <= x < bx + bw and by <= y < by + bh:
                    return int(did), bx, by, bw, bh
        except Exception:
            pass
        return None

    @classmethod
    def clamp_to_displays(cls, x: float, y: float) -> tuple[float, float]:
        """Clamp a point to the nearest active display rectangle."""
        try:
            err, ids, _count = Quartz.CGGetActiveDisplayList(16, None, None)
            if err or not ids:
                return x, y
            best = None
            for did in ids:
                b = Quartz.CGDisplayBounds(did)
                bx, by = float(b.origin.x), float(b.origin.y)
                bw, bh = float(b.size.width), float(b.size.height)
                if bx <= x <= bx + bw - 1.0 and by <= y <= by + bh - 1.0:
                    return x, y
                cx = min(max(x, bx), bx + bw - 1.0)
                cy = min(max(y, by), by + bh - 1.0)
                d = (cx - x) ** 2 + (cy - y) ** 2
                if best is None or d < best[0]:
                    best = (d, cx, cy)
            if best is not None:
                return best[1], best[2]
        except Exception:
            pass
        return x, y

    @classmethod
    def parameters(cls, did: int) -> tuple[float, float, float] | None:
        if not cls._init():
            return None
        try:
            origin = _CGPoint()
            factor = ctypes.c_double()
            flag = ctypes.c_uint8()
            rc = cls._sky.SLSGetZoomParametersForDisplay(
                cls._cid, int(did), ctypes.byref(origin),
                ctypes.byref(factor), ctypes.byref(flag),
            )
            if rc != 0:
                return None
            return float(origin.x), float(origin.y), float(factor.value)
        except Exception:
            return None

    @classmethod
    def set_origin(cls, did: int, x: float, y: float, factor: float) -> bool:
        if not cls._init():
            return False
        try:
            origin = _CGPoint(float(x), float(y))
            rc = cls._sky.SLSSetZoomParametersForDisplay(
                cls._cid, int(did), ctypes.byref(origin),
                1, 1, float(factor), 0.0,
            )
            return rc == 0
        except Exception:
            return False


class _CursorScale:
    """Read/change the system cursor size via SkyLight private API."""

    _ready: bool | None = None
    _cid: int = 0
    _lib = None

    @classmethod
    def _init(cls) -> bool:
        if cls._ready is not None:
            return cls._ready
        cls._ready = False
        try:
            lib = ctypes.CDLL(
                "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
            )
            lib.CGSMainConnectionID.restype = ctypes.c_uint32
            lib.CGSGetCursorScale.argtypes = [
                ctypes.c_uint32, ctypes.POINTER(ctypes.c_float)
            ]
            lib.CGSGetCursorScale.restype = ctypes.c_int
            lib.CGSSetCursorScale.argtypes = [ctypes.c_uint32, ctypes.c_float]
            lib.CGSSetCursorScale.restype = ctypes.c_int
            cls._cid = int(lib.CGSMainConnectionID())
            cls._lib = lib
            cls._ready = True
        except Exception:
            cls._ready = False
        return cls._ready

    @classmethod
    def get(cls) -> float | None:
        if not cls._init():
            return None
        try:
            value = ctypes.c_float(0.0)
            rc = cls._lib.CGSGetCursorScale(cls._cid, ctypes.byref(value))
            return float(value.value) if rc == 0 else None
        except Exception:
            return None

    @classmethod
    def set(cls, value: float) -> bool:
        if not cls._init():
            return False
        try:
            return cls._lib.CGSSetCursorScale(cls._cid, float(value)) == 0
        except Exception:
            return False


class _ShakeDetector:
    """Detect rapid back-and-forth pointer movement (shake-to-locate).

    Each axis keeps the cumulative position since its last direction change.
    A reversal only counts after at least REVERSAL_DEADBAND points of motion
    so normal small adjustments never look like a shake.  Three reversals
    inside WINDOW seconds trigger the cursor pulse.
    """

    WINDOW = 0.55
    REVERSAL_DEADBAND = 30.0
    FLIPS_REQUIRED = 3

    def __init__(self) -> None:
        self._axes = [self._new_axis(), self._new_axis()]

    @staticmethod
    def _new_axis() -> dict:
        return {"dir": 0, "cum": 0.0, "extreme": 0.0, "flips": deque(), "last_t": 0.0}

    def reset(self) -> None:
        self._axes = [self._new_axis(), self._new_axis()]

    def feed(self, dx: float, dy: float, now: float) -> bool:
        return (
            self._feed_axis(self._axes[0], float(dx), now)
            or self._feed_axis(self._axes[1], float(dy), now)
        )

    def _feed_axis(self, st: dict, delta: float, now: float) -> bool:
        if st["last_t"] and now - st["last_t"] > self.WINDOW:
            st["dir"] = 0
            st["cum"] = 0.0
            st["extreme"] = 0.0
            st["flips"].clear()
        st["last_t"] = now
        if delta == 0.0:
            return False

        st["cum"] += delta
        direction = st["dir"]
        if direction == 0:
            dist = st["cum"] - st["extreme"]
            if abs(dist) >= self.REVERSAL_DEADBAND:
                st["dir"] = 1 if dist > 0 else -1
                st["extreme"] = st["cum"]
            return False

        progress = (st["cum"] - st["extreme"]) * direction
        if progress > 0:
            st["extreme"] = st["cum"]
            return False
        if -progress < self.REVERSAL_DEADBAND:
            return False

        # Reversal confirmed: flip direction and record when it happened.
        st["dir"] = -direction
        st["extreme"] = st["cum"]
        flips = st["flips"]
        flips.append(now)
        cutoff = now - self.WINDOW
        while flips and flips[0] < cutoff:
            flips.popleft()
        if len(flips) >= self.FLIPS_REQUIRED:
            flips.clear()
            return True
        return False


class _CursorLocator:
    """Temporarily enlarge the macOS cursor after a shake-to-locate gesture."""

    HOLD = 0.9
    MIN_TARGET = 2.5
    SCALE_FACTOR = 2.5
    MAX_TARGET = 4.0

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._deadline = 0.0
        self._base: float | None = None
        self._target: float | None = None
        self._worker: threading.Thread | None = None

    def pulse(self) -> None:
        with self._lock:
            self._deadline = time.monotonic() + self.HOLD
            if self._base is None:
                base = _CursorScale.get()
                if base is None:
                    return
                target = min(
                    self.MAX_TARGET, max(self.MIN_TARGET, base * self.SCALE_FACTOR)
                )
                if target <= base + 0.05:
                    return
                if not _CursorScale.set(target):
                    return
                self._base = base
                self._target = target
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(
                    target=self._auto_restore,
                    name="pocketpad-cursor-locator",
                    daemon=True,
                )
                self._worker.start()

    def restore_now(self) -> None:
        with self._lock:
            self._deadline = 0.0
            self._restore_locked()

    def _auto_restore(self) -> None:
        while True:
            with self._lock:
                remaining = self._deadline - time.monotonic()
                if remaining <= 0:
                    self._worker = None
                    self._restore_locked()
                    return
            time.sleep(min(max(remaining, 0.01), 0.1))

    def _restore_locked(self) -> None:
        base, target = self._base, self._target
        self._base = None
        self._target = None
        if base is None:
            return
        current = _CursorScale.get()
        # Only restore if the cursor is still at the size we set; if the user
        # changed Pointer size in System Settings meanwhile, respect it.
        if current is not None and target is not None and abs(current - target) <= 0.05:
            _CursorScale.set(base)


def accessibility_trusted() -> bool:
    """True if this process may post synthetic input events to the system."""
    try:
        lib = ctypes.CDLL(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
        )
        lib.AXIsProcessTrusted.restype = ctypes.c_bool
        return bool(lib.AXIsProcessTrusted())
    except Exception:
        return True  # unknown; assume yes so we don't nag incorrectly



class _SpaceSwitcher:
    """Switch macOS Spaces directly through SkyLight (avoids flaky hotkeys)."""

    _ready: bool | None = None

    @classmethod
    def _init(cls) -> bool:
        if cls._ready is not None:
            return cls._ready
        cls._ready = False
        try:
            cls.sky = ctypes.CDLL(
                "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight"
            )
            cls.cg = ctypes.CDLL(
                "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
            )
            cls.cf = ctypes.CDLL(
                "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
            )
            cls.sky.CGSMainConnectionID.restype = ctypes.c_int32
            cls.sky.SLSCopyManagedDisplaySpaces.argtypes = [ctypes.c_int32]
            cls.sky.SLSCopyManagedDisplaySpaces.restype = ctypes.c_void_p
            cls.sky.SLSManagedDisplayGetCurrentSpace.argtypes = [
                ctypes.c_int32, ctypes.c_void_p
            ]
            cls.sky.SLSManagedDisplayGetCurrentSpace.restype = ctypes.c_uint64
            cls.sky.SLSManagedDisplaySetCurrentSpace.argtypes = [
                ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint64
            ]
            cls.sky.SLSManagedDisplaySetCurrentSpace.restype = None
            cls.cg.CGDisplayCreateUUIDFromDisplayID.argtypes = [ctypes.c_uint32]
            cls.cg.CGDisplayCreateUUIDFromDisplayID.restype = ctypes.c_void_p
            cls.cf.CFStringCreateWithCString.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32
            ]
            cls.cf.CFStringCreateWithCString.restype = ctypes.c_void_p
            cls.cf.CFStringGetCString.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_uint32
            ]
            cls.cf.CFStringGetCString.restype = ctypes.c_bool
            cls.cf.CFUUIDCreateString.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            cls.cf.CFUUIDCreateString.restype = ctypes.c_void_p
            cls.cf.CFPropertyListCreateData.argtypes = [
                ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int,
                ctypes.c_uint64, ctypes.c_void_p,
            ]
            cls.cf.CFPropertyListCreateData.restype = ctypes.c_void_p
            cls.cf.CFDataGetLength.argtypes = [ctypes.c_void_p]
            cls.cf.CFDataGetLength.restype = ctypes.c_long
            cls.cf.CFDataGetBytePtr.argtypes = [ctypes.c_void_p]
            cls.cf.CFDataGetBytePtr.restype = ctypes.POINTER(ctypes.c_char)
            cls.cf.CFRelease.argtypes = [ctypes.c_void_p]
            cls.cf.CFRelease.restype = None
            cls.conn = cls.sky.CGSMainConnectionID()
            cls._ready = True
        except Exception:
            cls._ready = False
        return cls._ready

    @classmethod
    def _cfstr(cls, text: str) -> int:
        return cls.cf.CFStringCreateWithCString(None, text.encode("utf-8"), 0x08000100)

    @classmethod
    def _displays(cls) -> list[dict]:
        arr = cls.sky.SLSCopyManagedDisplaySpaces(cls.conn)
        if not arr:
            return []
        data = cls.cf.CFPropertyListCreateData(None, arr, 200, 0, None)
        cls.cf.CFRelease(arr)
        if not data:
            return []
        try:
            ln = cls.cf.CFDataGetLength(data)
            ptr = cls.cf.CFDataGetBytePtr(data)
            raw = ctypes.string_at(ptr, ln)
            return plistlib.loads(raw)
        finally:
            cls.cf.CFRelease(data)

    @classmethod
    def _pointer_display_uuid(cls) -> str:
        p = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
        try:
            _err, ids, _cnt = Quartz.CGGetActiveDisplayList(16, None, None)
        except Exception:
            ids = []
        for did in ids:
            try:
                b = Quartz.CGDisplayBounds(did)
            except Exception:
                continue
            if b.origin.x <= p.x < b.origin.x + b.size.width and \
               b.origin.y <= p.y < b.origin.y + b.size.height:
                ref = cls.cg.CGDisplayCreateUUIDFromDisplayID(int(did))
                if not ref:
                    continue
                sref = cls.cf.CFUUIDCreateString(None, ref)
                cls.cf.CFRelease(ref)
                if not sref:
                    continue
                try:
                    buf = ctypes.create_string_buffer(128)
                    ok = cls.cf.CFStringGetCString(sref, buf, len(buf), 0x08000100)
                    if ok:
                        return buf.value.decode("utf-8")
                finally:
                    cls.cf.CFRelease(sref)
        return ""

    @classmethod
    def switch(cls, swipe_dir: str) -> bool:
        """swipe_dir: fingers moved 'left' or 'right'."""
        if swipe_dir not in ("left", "right") or not cls._init():
            return False
        try:
            displays = cls._displays()
            uuid = cls._pointer_display_uuid()
            multi = [
                d for d in displays
                if len(d.get("Spaces", [])) > 1
                and d.get("Display Identifier")
            ]
            if not multi:
                return False
            # Prefer the display under the pointer if it has multiple spaces;
            # otherwise use the other multi-space display (e.g. the external
            # monitor) instead of falling back to a no-op hotkey.
            target = next(
                (d for d in multi if d.get("Display Identifier") == uuid),
                multi[0],
            )
            did = target.get("Display Identifier")
            spaces = [
                int(sp["ManagedSpaceID"])
                for sp in target.get("Spaces", [])
                if "ManagedSpaceID" in sp
            ]
            if len(spaces) < 2:
                return False
            cf_did = cls._cfstr(did)
            try:
                current = int(cls.sky.SLSManagedDisplayGetCurrentSpace(cls.conn, cf_did))
            finally:
                cls.cf.CFRelease(cf_did)
            if current not in spaces:
                return False
            idx = spaces.index(current)
            # Fingers moving left = reveal the space on the right.
            nxt = idx + 1 if swipe_dir == "left" else idx - 1
            if nxt < 0 or nxt >= len(spaces):
                return False
            cf_did = cls._cfstr(did)
            try:
                cls.sky.SLSManagedDisplaySetCurrentSpace(
                    cls.conn, cf_did, int(spaces[nxt])
                )
            finally:
                cls.cf.CFRelease(cf_did)
            return True
        except Exception:
            return False


class InputController:
    """Translates protocol messages into macOS input events.

    All methods are thread-safe; the server drives them from one worker
    thread so ordering (move -> click -> key) is preserved.
    """

    MAX_STEP = 4000
    # Native NX_ZOOM gesture deltas: 1 delta ≈ 1% zoom factor, multiplied by
    # this scale from phone-pinch CSS-pixel spread.
    SCREEN_ZOOM_DELTA_PER_PX = 0.5
    SCREEN_ZOOM_DELTA_LIMIT = 8
    # Screen-edge inset (points) where the pointer pauses while panning a
    # zoomed viewport, so it stays visible instead of hiding at the bezel.
    ZOOM_EDGE_MARGIN = 40.0

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending_x = 0.0
        self._pending_y = 0.0
        self._left_down = False
        self._right_down = False
        self._swipe_proc: subprocess.Popen | None = None
        self._swipe_progress = 0.0
        self._swipe_native = False
        self._last_launchpad_toggle = 0.0
        self._launchpad_desired_open = False
        self._screen_zoom_acc = 0.0
        self._last_zoom_warning = 0.0
        self._shake_detector = _ShakeDetector()
        self._cursor_locator = _CursorLocator()
        self._live_text: str | None = None
        self._axless_pid: int | None = None
        self._axless_until = 0.0
        # Clear any modifier state left behind by a previous process/gesture.
        self._clear_modifiers()

    def _clear_modifiers(self) -> None:
        """Post key-up for modifier keys so Ctrl/Shift/Alt/Cmd cannot stay latched."""
        for code in _MODIFIER_UP_CODES:
            try:
                ev = Quartz.CGEventCreateKeyboardEvent(None, code, False)
                Quartz.CGEventSetFlags(ev, 0)
                Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
            except Exception:
                pass

    # ------------------------------------------------------------ dock swipe
    @staticmethod
    def _reap_swipe_proc(proc: subprocess.Popen) -> None:
        try:
            proc.wait(timeout=2.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _swipe_begin(self, axis: str, progress: float) -> None:
        """Start a live, trackpad-style Dock swipe animation."""
        self._swipe_cancel()
        self._swipe_progress = float(progress)
        self._swipe_native = False
        binary = _ensure_dock_swipe_helper()
        if not binary:
            return
        try:
            proc = subprocess.Popen(
                [str(binary)],
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                text=True,
                bufsize=1,
            )
        except Exception as exc:
            log.warning("failed to start dockswipe helper: %s", exc)
            return
        try:
            if proc.stdin is None:
                raise RuntimeError("no stdin")
            proc.stdin.write(f"begin {axis} {self._swipe_progress:.4f}\n")
            proc.stdin.flush()
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            return
        self._swipe_proc = proc
        self._swipe_native = True

    def _swipe_changed(self, progress: float) -> None:
        self._swipe_progress = float(progress)
        proc = self._swipe_proc
        if not proc or proc.poll() is not None or proc.stdin is None:
            return
        try:
            proc.stdin.write(f"changed {self._swipe_progress:.4f}\n")
            proc.stdin.flush()
        except Exception:
            self._swipe_proc = None
            self._reap_swipe_proc(proc)

    def _swipe_finish(
        self, progress: float, cancel: bool = False, velocity: float = 0.0
    ) -> None:
        self._swipe_progress = float(progress)
        proc = self._swipe_proc
        native = self._swipe_native
        self._swipe_proc = None
        self._swipe_native = False
        if proc is None:
            # Native helper unavailable: fall back to an instant Space switch
            # only when the user completed a swipe (better than nothing).
            if not cancel and not native:
                direction = "right" if self._swipe_progress > 0 else "left"
                if abs(self._swipe_progress) >= 1.0:
                    _SpaceSwitcher.switch(direction)
            return
        try:
            if proc.stdin is not None and proc.poll() is None:
                cmd = "cancel" if cancel else "end"
                proc.stdin.write(
                    f"{cmd} {self._swipe_progress:.4f} {float(velocity):.3f}\n"
                )
                proc.stdin.flush()
                proc.stdin.close()
        except Exception:
            pass
        threading.Thread(
            target=self._reap_swipe_proc, args=(proc,), daemon=True
        ).start()

    def _swipe_cancel(self) -> None:
        if self._swipe_proc is not None:
            self._swipe_finish(self._swipe_progress, cancel=True, velocity=0.0)

    # ------------------------------------------------------------------ mouse
    def _position(self) -> tuple[float, float]:
        p = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
        return float(p.x), float(p.y)

    def _post_mouse(
        self,
        etype: int,
        button: int,
        x: float,
        y: float,
        clicks: int = 1,
        dx: int = 0,
        dy: int = 0,
    ) -> None:
        ev = Quartz.CGEventCreateMouseEvent(None, etype, (x, y), button)
        # Phone pointer events must be modifier-neutral.  CGEventCreateMouseEvent
        # inherits the current global flags, so a stray Shift/Cmd/Alt (physical
        # key stuck, another app, or an interrupted shortcut) would turn a drag
        # into Shift-drag (e.g. HapiGo's rectangle tool constrains to a square).
        Quartz.CGEventSetFlags(ev, 0)
        if etype in _CLICK_DOWN or etype in _CLICK_UP:
            Quartz.CGEventSetIntegerValueField(
                ev, Quartz.kCGMouseEventClickState, clicks
            )
        if dx or dy:
            # Include deltas like a real mouse; Accessibility Zoom uses them
            # for edge panning when the magnifier is active.
            Quartz.CGEventSetIntegerValueField(
                ev, Quartz.kCGMouseEventDeltaX, int(dx)
            )
            Quartz.CGEventSetIntegerValueField(
                ev, Quartz.kCGMouseEventDeltaY, int(dy)
            )
        # Post at session level: while Accessibility Zoom is active, events
        # injected at the HID tap have their coordinates scaled around the
        # zoom anchor, so repeated moves stall before reaching the screen
        # edge (and drags/clicks land in the wrong place). Session events
        # bypass that transform and use normal screen coordinates.
        Quartz.CGEventPost(Quartz.kCGSessionEventTap, ev)

    def _pan_axis(
        self,
        origin: float,
        min_origin: float,
        max_origin: float,
        lo_edge: float,
        hi_edge: float,
        pos: float,
        delta: int,
    ) -> tuple[float, float, bool]:
        """Apply edge panning for one axis; returns (new_pos, new_origin, changed).

        Coordinates here are Accessibility Zoom *content* coordinates (the
        same space as CGEvent locations and the SkyLight zoom origin). The
        visible viewport is [origin - half, origin + half]; the pointer must
        stay inside that rectangle, not merely inside the physical display.
        """
        if delta == 0:
            return pos, origin, False
        target = pos + delta
        if lo_edge <= target <= hi_edge:
            return target, origin, False

        if target < lo_edge:
            if origin <= min_origin:
                return target, origin, False
            overflow = target - lo_edge  # negative content units past edge
            room = origin - min_origin     # positive content units available
            pan = max(overflow, -room)
            if pan == 0.0:
                return target, origin, False
            return target, origin + pan, True

        if origin >= max_origin:
            return target, origin, False
        overflow = target - hi_edge
        room = max_origin - origin
        pan = min(overflow, room)
        if pan == 0.0:
            return target, origin, False
        return target, origin + pan, True

    def _zoom_edge_pan(
        self, x: float, y: float, ix: int, iy: int
    ) -> tuple[float, float, bool]:
        """When zoomed, pan the magnified viewport at the visible edge instead
        of letting the real pointer leave the magnified region early.

        The real pointer (CGEvent location) is in content coordinates. Its
        on-screen position is (real - viewport_origin) * factor + display
        centre. When it reaches the edge of the visible viewport, moving the
        viewport origin by the same content delta keeps the pointer pinned to
        that edge on screen while the magnified content pans underneath it.
        """
        display = _AccessibilityZoom.display_at(x, y)
        if display is None:
            return (*_AccessibilityZoom.clamp_to_displays(x + ix, y + iy), False)
        did, bx, by, bw, bh = display
        params = _AccessibilityZoom.parameters(did)
        if params is None:
            return (*_AccessibilityZoom.clamp_to_displays(x + ix, y + iy), False)
        ox, oy, factor = params
        if factor <= 1.001:
            return (*_AccessibilityZoom.clamp_to_displays(x + ix, y + iy), False)

        half_w = bw / (2.0 * factor)
        half_h = bh / (2.0 * factor)
        min_ox = bx + half_w
        max_ox = bx + bw - half_w
        min_oy = by + half_h
        max_oy = by + bh - half_h
        if min_ox > max_ox:
            min_ox = max_ox = bx + bw / 2.0
        if min_oy > max_oy:
            min_oy = max_oy = by + bh / 2.0

        # Keep the on-screen pointer ZOOM_EDGE_MARGIN pixels inside the
        # physical display while pinned; convert that inset to content units.
        margin_cx = min(self.ZOOM_EDGE_MARGIN / factor, half_w * 0.5)
        margin_cy = min(self.ZOOM_EDGE_MARGIN / factor, half_h * 0.5)
        nx, nox, x_changed = self._pan_axis(
            ox, min_ox, max_ox,
            ox - half_w + margin_cx, ox + half_w - margin_cx,
            x, ix,
        )
        ny, noy, y_changed = self._pan_axis(
            oy, min_oy, max_oy,
            oy - half_h + margin_cy, oy + half_h - margin_cy,
            y, iy,
        )
        if x_changed or y_changed:
            _AccessibilityZoom.set_origin(did, nox, noy, factor)

        # If the final point is outside every active display (the outer edge
        # of the whole desktop), keep the pointer clamped to this display's
        # edge rather than letting it disappear into empty coordinate space.
        x_max = bx + bw - 1.0
        y_max = by + bh - 1.0
        if _AccessibilityZoom.display_at(nx, ny) is None:
            if nx < bx or nx > x_max:
                nx = min(max(nx, bx), x_max)
            if ny < by or ny > y_max:
                ny = min(max(ny, by), y_max)
        return nx, ny, True

    def move(self, dx: float, dy: float) -> None:
        dx = max(-self.MAX_STEP, min(self.MAX_STEP, float(dx)))
        dy = max(-self.MAX_STEP, min(self.MAX_STEP, float(dy)))
        trigger_shake = False
        with self._lock:
            self._pending_x += dx
            self._pending_y += dy
            ix = int(self._pending_x)
            iy = int(self._pending_y)
            if self._left_down or self._right_down:
                self._shake_detector.reset()
            else:
                trigger_shake = self._shake_detector.feed(dx, dy, time.monotonic())
            if ix != 0 or iy != 0:
                self._pending_x -= ix
                self._pending_y -= iy
                x, y = self._position()
                nx, ny, zoomed = self._zoom_edge_pan(x, y, ix, iy)
                # While zoomed we pan the viewport via SkyLight, so omit delta
                # fields (macOS would otherwise edge-pan on them as well and the
                # two mechanisms would fight).
                ddx, ddy = (0, 0) if zoomed else (ix, iy)
                if self._left_down:
                    self._post_mouse(
                        Quartz.kCGEventLeftMouseDragged, Quartz.kCGMouseButtonLeft, nx, ny,
                        dx=ddx, dy=ddy,
                    )
                elif self._right_down:
                    self._post_mouse(
                        Quartz.kCGEventRightMouseDragged, Quartz.kCGMouseButtonRight, nx, ny,
                        dx=ddx, dy=ddy,
                    )
                else:
                    self._post_mouse(
                        Quartz.kCGEventMouseMoved, Quartz.kCGMouseButtonLeft, nx, ny,
                        dx=ddx, dy=ddy,
                    )
        if trigger_shake:
            self._cursor_locator.pulse()

    def click(self, button: str = "left", count: int = 1) -> None:
        count = max(1, min(3, int(count)))
        with self._lock:
            self._shake_detector.reset()
            x, y = self._position()
            if button == "right":
                down = Quartz.kCGEventRightMouseDown
                up = Quartz.kCGEventRightMouseUp
                mb = Quartz.kCGMouseButtonRight
            else:
                down = Quartz.kCGEventLeftMouseDown
                up = Quartz.kCGEventLeftMouseUp
                mb = Quartz.kCGMouseButtonLeft
            for i in range(1, count + 1):
                self._post_mouse(down, mb, x, y, clicks=i)
                time.sleep(0.01)
                self._post_mouse(up, mb, x, y, clicks=i)
                if i < count:
                    time.sleep(0.06)

    def mouse_down(self, button: str = "left") -> None:
        with self._lock:
            x, y = self._position()
            if button == "right":
                self._right_down = True
                self._post_mouse(
                    Quartz.kCGEventRightMouseDown, Quartz.kCGMouseButtonRight, x, y
                )
            else:
                self._left_down = True
                self._post_mouse(
                    Quartz.kCGEventLeftMouseDown, Quartz.kCGMouseButtonLeft, x, y
                )

    def mouse_up(self, button: str = "left") -> None:
        with self._lock:
            x, y = self._position()
            if button == "right":
                self._right_down = False
                self._post_mouse(
                    Quartz.kCGEventRightMouseUp, Quartz.kCGMouseButtonRight, x, y
                )
            else:
                self._left_down = False
                self._post_mouse(
                    Quartz.kCGEventLeftMouseUp, Quartz.kCGMouseButtonLeft, x, y
                )

    def release_all(self) -> None:
        self._swipe_cancel()
        self._cursor_locator.restore_now()
        self._shake_detector.reset()
        self._live_text = None
        self.clear_axless_focus()
        with self._lock:
            x, y = self._position()
            if self._left_down:
                self._left_down = False
                self._post_mouse(
                    Quartz.kCGEventLeftMouseUp, Quartz.kCGMouseButtonLeft, x, y
                )
            if self._right_down:
                self._right_down = False
                self._post_mouse(
                    Quartz.kCGEventRightMouseUp, Quartz.kCGMouseButtonRight, x, y
                )
            self._clear_modifiers()

    # ----------------------------------------------------------------- scroll
    def scroll(self, dy: float, dx: float = 0.0) -> None:
        # Client convention: dy > 0 means "scroll content down".
        # Quartz wheel convention: positive = up.
        v = max(-2000, min(2000, int(round(-float(dy)))))
        h = max(-2000, min(2000, int(round(-float(dx)))))
        if v == 0 and h == 0:
            return
        with self._lock:
            if h:
                ev = Quartz.CGEventCreateScrollWheelEvent(
                    None, Quartz.kCGScrollEventUnitPixel, 2, v, h
                )
            else:
                ev = Quartz.CGEventCreateScrollWheelEvent(
                    None, Quartz.kCGScrollEventUnitPixel, 1, v
                )
            Quartz.CGEventSetFlags(ev, 0)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)

    def zoom(self, dy: float) -> None:
        """Two-finger pinch → smooth macOS Accessibility screen zoom.

        Posts native NX_ZOOM gesture events (type 28) that the system's
        Accessibility Zoom listener consumes and animates itself. Requires
        “Use scroll gesture with modifier keys to zoom” / 配合修饰键使用滚动手势缩放
        in System Settings → Accessibility → Zoom (closeViewScrollWheelToggle=1).
        """
        try:
            dy = float(dy)
        except (TypeError, ValueError):
            return
        if not dy:
            return
        if not _screen_zoom_gesture_enabled():
            now = time.monotonic()
            if now - self._last_zoom_warning > 30:
                self._last_zoom_warning = now
                log.warning(
                    "screen zoom skipped: enable System Settings → "
                    "Accessibility → Zoom → Use scroll gesture with modifier keys to zoom"
                )
            return
        with self._lock:
            # A direction change starts a fresh pinch instead of spending the
            # old residual first.
            if self._screen_zoom_acc and (self._screen_zoom_acc > 0) != (dy > 0):
                self._screen_zoom_acc = 0.0
            acc = self._screen_zoom_acc + dy * self.SCREEN_ZOOM_DELTA_PER_PX
            delta = int(acc)
            self._screen_zoom_acc = acc - delta
            if delta == 0:
                return
            limit = self.SCREEN_ZOOM_DELTA_LIMIT
            delta = max(-limit, min(limit, delta))
            try:
                ev = Quartz.CGEventCreate(None)
                Quartz.CGEventSetType(ev, 28)  # NX_ZOOM
                Quartz.CGEventSetIntegerValueField(ev, 11, delta)  # deltaAxis1
                loc = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
                Quartz.CGEventSetLocation(ev, loc)
                Quartz.CGEventPost(Quartz.kCGSessionEventTap, ev)
            except Exception as exc:
                log.warning("screen zoom event failed: %s", exc)

    def _send_key_events(
        self, code: int, flags: int, mod_codes: list[int]
    ) -> None:
        """Post a key chord with real modifier down/up (lock must be held)."""
        # Press real modifier keys so the system tracks their state, then
        # release them explicitly afterwards (setting only event flags can
        # leave e.g. Control visually stuck, turning later clicks into
        # Control-click = right click, and can make chords flaky).
        # Arrow-key symbolic hotkeys (Mission Control / spaces) are
        # registered with the secondary-Fn flag set by macOS.
        if code in (123, 124, 125, 126):
            flags |= Quartz.kCGEventFlagMaskSecondaryFn
        for mc in mod_codes:
            ev = Quartz.CGEventCreateKeyboardEvent(None, mc, True)
            if flags:
                Quartz.CGEventSetFlags(ev, flags)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
            time.sleep(0.02)
        try:
            for is_down in (True, False):
                ev = Quartz.CGEventCreateKeyboardEvent(None, code, is_down)
                if flags:
                    Quartz.CGEventSetFlags(ev, flags)
                Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
                time.sleep(0.05 if is_down else 0.02)
        finally:
            for mc in reversed(mod_codes):
                ev = Quartz.CGEventCreateKeyboardEvent(None, mc, False)
                Quartz.CGEventSetFlags(ev, 0)
                Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
                time.sleep(0.02)

    # --------------------------------------------------------------- keyboard
    def key(self, combo: str, count: int = 1) -> None:
        parts = [p.strip().lower() for p in str(combo).split("+") if p.strip()]
        if not parts:
            return
        code = KEY_CODES.get(parts[-1])
        if code is None:
            return
        flags = 0
        mod_codes: list[int] = []
        for mod in parts[:-1]:
            flags |= MODIFIER_FLAGS.get(mod, 0)
            mc = MODIFIER_KEYCODES.get(mod)
            if mc is not None and mc not in mod_codes:
                mod_codes.append(mc)
        try:
            count = max(1, min(int(count), 5))
        except (TypeError, ValueError):
            count = 1
        with self._lock:
            for i in range(count):
                self._send_key_events(code, flags, mod_codes)
                if i + 1 < count:
                    time.sleep(0.08)

    def paste(self, text: str, enter: bool = False) -> None:
        """Set clipboard, press Cmd+V, then restore the old clipboard."""
        text = str(text)
        # A Finder-launched app has no LANG/LC_CTYPE.  In that environment
        # macOS pbcopy/pbpaste silently use a non-UTF-8 encoding: pbcopy exits
        # 0 while writing an empty clipboard, so Cmd+V pastes nothing.  Force
        # a UTF-8 locale for the clipboard tools regardless of app env.
        env = os.environ.copy()
        for key in ("LC_ALL", "LC_MESSAGES"):
            env.pop(key, None)
        env["LANG"] = "en_US.UTF-8"
        env["LC_CTYPE"] = "UTF-8"
        old: str | None = None
        try:
            r = subprocess.run(
                ["/usr/bin/pbpaste"], capture_output=True, timeout=1, env=env
            )
            old = r.stdout.decode("utf-8", errors="replace")
        except Exception:
            old = None
        try:
            r = subprocess.run(
                ["/usr/bin/pbcopy"], input=text.encode("utf-8"),
                timeout=2, env=env, capture_output=True,
            )
            if r.returncode != 0:
                log.warning("pbcopy failed: %s", r.stderr.decode(errors="replace"))
                return
        except Exception:
            log.exception("pbcopy error")
            return
        try:
            from .focus_watch import _attr, _frontmost_pid, focused_editable

            pid = _frontmost_pid()
            focused = focused_editable(pid) if pid is not None else None
            role = _attr(focused[1], "AXRole") if focused else None
            log.info(
                "paste: len=%d enter=%s front=%s focused=%s cursor=%s",
                len(text), enter, pid, role, self._position(),
            )
        except Exception:
            pass
        time.sleep(0.05)
        self.key("cmd+v")
        if enter:
            time.sleep(0.12)
            self.key("return")
        if old is not None:
            def restore() -> None:
                time.sleep(1.0)
                try:
                    # Don't clobber a clipboard the user changed meanwhile.
                    cur = subprocess.run(
                        ["/usr/bin/pbpaste"], capture_output=True, timeout=1, env=env
                    )
                    if cur.stdout.decode("utf-8", errors="replace") != text:
                        return
                    subprocess.run(
                        ["/usr/bin/pbcopy"], input=old.encode("utf-8"),
                        timeout=2, env=env,
                    )
                except Exception:
                    pass

            threading.Thread(target=restore, daemon=True).start()

    # ------------------------------------------------------------ live typing
    @staticmethod
    def _live_focus():
        try:
            from .focus_watch import _frontmost_pid, focused_editable

            pid = _frontmost_pid()
            return focused_editable(pid) if pid is not None else None
        except Exception:
            return None

    def _has_editable_focus(self) -> bool:
        return self._live_focus() is not None or self.axless_active()

    def begin_axless_focus(self) -> None:
        """Remember an AX-inaccessible app's focused input for this session."""
        try:
            from .focus_watch import _frontmost_pid

            pid = _frontmost_pid()
        except Exception:
            pid = None
        if pid is None:
            return
        self._axless_pid = int(pid)
        self._axless_until = time.monotonic() + 1800.0

    def clear_axless_focus(self) -> None:
        self._axless_pid = None
        self._axless_until = 0.0

    def axless_active(self) -> bool:
        pid = self._axless_pid
        if pid is None or time.monotonic() >= self._axless_until:
            return False
        try:
            from .focus_watch import _frontmost_pid

            return _frontmost_pid() == pid
        except Exception:
            return False

    @staticmethod
    def _set_live_selection(focused, start: int, end: int) -> None:
        """Set an absolute UTF-16 selection range on the focused Mac field."""
        if focused is None:
            return
        try:
            if start > end:
                start, end = end, start
            value = AX.AXValueCreate(AX.kAXValueCFRangeType, (start, end - start))
            err = AX.AXUIElementSetAttributeValue(
                focused[1], AX.kAXSelectedTextRangeAttribute, value
            )
            if err != 0:
                log.debug("AXSelectedTextRange set failed: %s", err)
        except Exception:
            log.debug("live selection sync failed", exc_info=True)

    @staticmethod
    def _apply_live_selection(
        focused, text: str, sel_start, sel_end, prefix_len: int = 0
    ) -> None:
        """Move the focused Mac field's caret/selection using the phone offsets."""
        if focused is None or sel_start is None or sel_end is None:
            return
        try:
            if isinstance(sel_start, bool) or isinstance(sel_end, bool):
                return
            length = len(text.encode("utf-16-le", "surrogatepass")) // 2
            start = max(0, min(int(sel_start), length))
            end = max(0, min(int(sel_end), length))
            if start > end:
                start, end = end, start
            abs_start = prefix_len + start
            abs_end = prefix_len + end
            if prefix_len:
                # Electron/tiptap (Orca) reports and accepts AX offsets that
                # are shifted by one once an inline attachment placeholder
                # (图片 #N / 文件：...) exists in the field. A caret at the end
                # of the raw AXValue is raw_len - 1, and selecting [prefix_len,
                # raw_len) is (prefix_len - 1, raw_len - 1).
                abs_start = max(0, abs_start - 1)
                abs_end = max(0, abs_end - 1)
            InputController._set_live_selection(focused, abs_start, abs_end)
        except Exception:
            log.debug("live selection sync failed", exc_info=True)

    def _live_paste(self, text: str, select_all: bool = False) -> None:
        """Paste a live-sync chunk, restoring the clipboard right afterwards."""
        env = os.environ.copy()
        for key in ("LC_ALL", "LC_MESSAGES"):
            env.pop(key, None)
        env["LANG"] = "en_US.UTF-8"
        env["LC_CTYPE"] = "UTF-8"
        old: str | None = None
        try:
            r = subprocess.run(
                ["/usr/bin/pbpaste"], capture_output=True, timeout=1, env=env
            )
            old = r.stdout.decode("utf-8", errors="replace")
        except Exception:
            old = None
        try:
            r = subprocess.run(
                ["/usr/bin/pbcopy"], input=text.encode("utf-8"),
                timeout=2, env=env, capture_output=True,
            )
            if r.returncode != 0:
                log.warning("live pbcopy failed: %s", r.stderr.decode(errors="replace"))
                return
        except Exception:
            log.exception("live pbcopy error")
            return
        try:
            if select_all:
                self.key("cmd+a")
            self.key("cmd+v")
        finally:
            time.sleep(0.06)
            if old is not None:
                try:
                    cur = subprocess.run(
                        ["/usr/bin/pbpaste"], capture_output=True, timeout=1, env=env
                    )
                    if cur.stdout.decode("utf-8", errors="replace") == text:
                        subprocess.run(
                            ["/usr/bin/pbcopy"], input=old.encode("utf-8"),
                            timeout=2, env=env, capture_output=True,
                        )
                except Exception:
                    pass

    @staticmethod
    def _save_pasteboard() -> list[list[tuple[str, bytes]]]:
        """Snapshot every item/type on the general pasteboard for restoration."""
        try:
            from AppKit import NSPasteboard

            pb = NSPasteboard.generalPasteboard()
            saved: list[list[tuple[str, bytes]]] = []
            for item in pb.pasteboardItems() or []:
                entries: list[tuple[str, bytes]] = []
                for typ in item.types() or []:
                    data = item.dataForType_(typ)
                    if data is not None:
                        entries.append((str(typ), bytes(data)))
                if entries:
                    saved.append(entries)
            return saved
        except Exception:
            log.debug("pasteboard snapshot failed", exc_info=True)
            return []

    @staticmethod
    def _restore_pasteboard(saved: list[list[tuple[str, bytes]]]) -> None:
        try:
            from AppKit import NSData, NSPasteboard, NSPasteboardItem

            pb = NSPasteboard.generalPasteboard()
            pb.clearContents()
            if not saved:
                return
            items = []
            for entries in saved:
                item = NSPasteboardItem.alloc().init()
                for typ, raw in entries:
                    data = NSData.dataWithBytes_length_(raw, len(raw))
                    item.setData_forType_(data, typ)
                items.append(item)
            if items:
                pb.writeObjects_(items)
        except Exception:
            log.debug("pasteboard restore failed", exc_info=True)

    @staticmethod
    def _safe_upload_name(name: str) -> str:
        raw = str(name or "").replace("\x00", "").replace("\\", "/")
        base = raw.rsplit("/", 1)[-1].strip()
        base = "".join(ch for ch in base if ch >= " " and ch != "\x7f")
        if base in ("", ".", ".."):
            base = "file"
        if len(base) > 160:
            p = Path(base)
            suffix = p.suffix[:20]
            base = (p.stem[: 160 - len(suffix)] or "file") + suffix
        return base

    @staticmethod
    def _received_dir() -> Path:
        base = Path(
            os.environ.get("POCKETPAD_STATE_DIR")
            or (Path.home() / ".config" / "pocketpad")
        ).expanduser()
        folder = base / "received"
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        return folder

    @staticmethod
    def _unique_path(folder: Path, filename: str) -> Path:
        candidate = folder / filename
        if not candidate.exists():
            return candidate
        p = Path(filename)
        stem, suffix = p.stem, p.suffix
        for i in range(1, 10000):
            candidate = folder / f"{stem} ({i}){suffix}"
            if not candidate.exists():
                return candidate
        return folder / f"{stem}-{int(time.time())}{suffix}"

    def paste_file(self, path: Path, filename: str = "") -> dict:
        """Keep an uploaded file under the app data dir and paste it as a file attachment."""
        if not self._has_editable_focus():
            return {"ok": False, "error": "当前没有聚焦的可编辑输入框"}
        folder = self._received_dir()
        safe_name = self._safe_upload_name(filename or Path(path).name)
        dest = self._unique_path(folder, safe_name)
        try:
            shutil.copyfile(path, dest)
        except Exception:
            log.exception("file save failed")
            return {"ok": False, "error": "保存文件失败"}
        try:
            from AppKit import NSURL, NSPasteboard

            pb = NSPasteboard.generalPasteboard()
            saved = self._save_pasteboard()
            url = NSURL.fileURLWithPath_(str(dest))
            pb.clearContents()
            if not pb.writeObjects_([url]):
                self._restore_pasteboard(saved)
                return {"ok": False, "error": "写入剪贴板失败"}
            time.sleep(0.06)
            self.key("cmd+v")
            time.sleep(0.8)
            try:
                cur = pb.pasteboardItems() or []
                same = False
                if len(cur) == 1:
                    val = cur[0].stringForType_("public.file-url")
                    if val is not None and str(val) == str(url.absoluteString()):
                        same = True
                if same:
                    self._restore_pasteboard(saved)
            except Exception:
                self._restore_pasteboard(saved)
            log.info(
                "file pasted: %s (%d bytes, saved to %s)",
                dest.name, dest.stat().st_size, dest,
            )
            self._live_text = None
            return {"ok": True, "name": dest.name, "path": str(dest)}
        except Exception:
            log.exception("file paste failed")
            return {"ok": False, "error": "粘贴文件失败"}

    def paste_image_file(self, path: Path) -> dict:
        """Convert an uploaded image to PNG, put it on the Mac clipboard, and Cmd+V it."""
        if not self._has_editable_focus():
            return {"ok": False, "error": "当前没有聚焦的可编辑输入框"}
        import tempfile

        with tempfile.TemporaryDirectory(prefix="pocketpad-img-") as tmp:
            png = Path(tmp) / "image.png"
            try:
                res = subprocess.run(
                    ["/usr/bin/sips", "-s", "format", "png", str(path), "--out", str(png)],
                    capture_output=True,
                    timeout=15,
                )
            except Exception as exc:
                log.warning("image convert error: %s", exc)
                return {"ok": False, "error": "图片转换失败"}
            if res.returncode != 0 or not png.exists():
                log.warning(
                    "image convert failed: %s",
                    res.stderr.decode("utf-8", errors="replace").strip(),
                )
                return {"ok": False, "error": "无法识别图片格式"}
            png_data = png.read_bytes()
            tiff_data = None
            try:
                from AppKit import NSImage

                img = NSImage.alloc().initWithContentsOfFile_(str(png))
                if img is not None:
                    tiff = img.TIFFRepresentation()
                    if tiff is not None:
                        tiff_data = bytes(tiff)
            except Exception:
                pass

        try:
            from AppKit import (
                NSData,
                NSPasteboard,
                NSPasteboardItem,
            )

            pb = NSPasteboard.generalPasteboard()
            saved = self._save_pasteboard()
            item = NSPasteboardItem.alloc().init()
            item.setData_forType_(
                NSData.dataWithBytes_length_(png_data, len(png_data)), "public.png"
            )
            if tiff_data:
                item.setData_forType_(
                    NSData.dataWithBytes_length_(tiff_data, len(tiff_data)),
                    "public.tiff",
                )
            pb.clearContents()
            pb.writeObjects_([item])
            time.sleep(0.06)
            self.key("cmd+v")
            time.sleep(0.8)
            # Restore the user's clipboard unless they replaced it in the meantime.
            try:
                cur = pb.pasteboardItems() or []
                same = False
                if len(cur) == 1:
                    for typ in cur[0].types() or []:
                        if str(typ) == "public.png":
                            d = cur[0].dataForType_(typ)
                            if d is not None and bytes(d) == png_data:
                                same = True
                            break
                if same:
                    self._restore_pasteboard(saved)
            except Exception:
                self._restore_pasteboard(saved)
            log.info("image pasted: bytes=%d", len(png_data))
            # Image attachments aren't representable in the phone textarea.
            # Drop the text-sync baseline and let the phone switch to plain
            # append mode so it can't select-all/replace the pasted image.
            self._live_text = None
            return {"ok": True}
        except Exception:
            log.exception("image paste failed")
            return {"ok": False, "error": "粘贴图片失败"}

    def _live_replace(self, text: str, focused=None) -> None:
        prefix_len = self._live_prefix_len(focused)
        if prefix_len:
            # Attachments before the editable suffix are immutable: replace
            # only the text after the last attachment placeholder.
            try:
                raw = self._live_value(focused[1])
                total = self._utf16_len(raw) if isinstance(raw, str) else prefix_len
            except Exception:
                total = prefix_len
            # Same one-offset AX quirk as _apply_live_selection: select only
            # the suffix after the attachment prefix.
            ax_start = max(0, prefix_len - 1)
            ax_end = max(ax_start, total - 1)
            self._set_live_selection(focused, ax_start, ax_end)
            if text:
                self._live_paste(text, select_all=False)
            else:
                self.key("delete")
            return
        if text:
            self._live_paste(text, select_all=True)
        else:
            self.key("cmd+a")
            self.key("delete")

    def _live_backspaces(self, count: int) -> None:
        with self._lock:
            for _ in range(count):
                for is_down in (True, False):
                    ev = Quartz.CGEventCreateKeyboardEvent(None, 51, is_down)
                    Quartz.CGEventSetFlags(ev, 0)
                    Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)
                    time.sleep(0.02 if is_down else 0.015)

    @staticmethod
    def _can_backspace(removed: str) -> bool:
        if not removed or len(removed) > 32:
            return False
        for ch in removed:
            if unicodedata.combining(ch) or ch in ("\u200d", "\ufe0e", "\ufe0f"):
                return False
            if unicodedata.category(ch) in ("Mn", "Me"):
                return False
        return True

    @staticmethod
    def _utf16_len(text: str) -> int:
        return len(text.encode("utf-16-le", "surrogatepass")) // 2

    @staticmethod
    def _live_prefix_len(focused) -> int:
        if focused is None:
            return 0
        try:
            raw = InputController._live_value(focused[1])
            if isinstance(raw, str):
                return InputController._split_live_value(raw)[0]
        except Exception:
            pass
        return 0

    @staticmethod
    def _split_live_value(raw: str) -> tuple[int, str]:
        """Split an AXValue into (immutable attachment prefix length, editable text).

        The Mac editor keeps all content through its last attachment token
        (``图片 #1`` / ``文件：...``). The phone textarea mirrors only the text
        after that point, so typing on the phone appends to the attachment
        instead of replacing it.
        """
        if not isinstance(raw, str):
            return 0, ""
        matches = list(_ATTACHMENT_TOKEN_RE.finditer(raw))
        if not matches:
            return 0, raw
        pos = matches[-1].end()
        tail = raw[pos:]
        m = re.match(r"[ \t]*(?:\n[ \t]*)?", tail)
        if m:
            pos += m.end()
        return InputController._utf16_len(raw[:pos]), raw[pos:]

    def _caret_to_end(self) -> None:
        # Keyboard navigation beats AX range offsets in rich editors: after
        # "图片 #1 " (or "图片 #1\n text") cmd+a/right collapses the caret at
        # the real end of the field without touching the attachment.
        self.key("cmd+a")
        self.key("right")
        time.sleep(0.06)

    def _apply_live_text(self, text: str, focused=None) -> None:
        prefix_len = self._live_prefix_len(focused)
        old = self._live_text
        if old is None:
            if text:
                if prefix_len:
                    self._caret_to_end()
                    self._live_paste(text, select_all=False)
                else:
                    self._live_replace(text, focused)
                self._live_text = text
            return
        if text == old:
            return
        if text.startswith(old):
            suffix = text[len(old):]
            if suffix:
                # Always append at the end of the Mac field; its caret may not
                # be at the end after syncing the phone selection.
                if focused is not None:
                    if prefix_len:
                        self._caret_to_end()
                    else:
                        end = self._utf16_len(old)
                        self._apply_live_selection(focused, old, end, end, prefix_len)
                self._live_paste(suffix, select_all=False)
            self._live_text = text
            return
        if old.startswith(text):
            removed = old[len(text):]
            if self._can_backspace(removed):
                if focused is not None:
                    # Backspace deletes before the caret, so place it at the end
                    # of the old (longer) text, not the new shorter text.
                    if prefix_len:
                        self._caret_to_end()
                    else:
                        end = self._utf16_len(old)
                        self._apply_live_selection(focused, old, end, end, prefix_len)
                self._live_backspaces(len(removed))
                self._live_text = text
                return
        self._live_replace(text, focused)
        self._live_text = text

    @staticmethod
    def _live_value(element):
        """Read the real field text; some apps expose their placeholder as AXValue."""
        from .focus_watch import _attr

        text = _attr(element, AX.kAXValueAttribute)
        if not isinstance(text, str):
            return None
        ph = _attr(element, "AXPlaceholderValue")
        if isinstance(ph, str) and ph and text in (ph, ph + "\n"):
            return ""
        # Chromium/Electron contenteditable (e.g. Orca's tiptap input) reports
        # the grey placeholder as AXValue with a trailing newline when empty.
        for key in ("AXTitle", "AXDescription"):
            cand = _attr(element, key)
            if isinstance(cand, str) and cand and text == cand + "\n":
                return ""
        return text

    @staticmethod
    def _live_has_attachment(text: str) -> bool:
        """Detect rich-text attachment placeholders exposed in AXValue.

        Electron/tiptap (e.g. Orca's chat box) renders attachments as
        ``图片 #1`` or ``文件：name.ext`` in AXValue. Treating those as editable
        text makes phone sync show fake placeholders and lets a full replace
        delete the attached file/image.
        """
        return bool(_ATTACHMENT_TOKEN_RE.search(text))

    @staticmethod
    def _read_live_state(focused):
        """Read (text, selStart, selEnd) from a focused AX editable element."""
        if focused is None:
            return None
        try:
            from .focus_watch import _attr

            element = focused[1]
            raw_text = InputController._live_value(element)
            if not isinstance(raw_text, str):
                return None
            prefix_len, text = InputController._split_live_value(raw_text)
            full_length = len(raw_text.encode("utf-16-le", "surrogatepass")) // 2
            length = len(text.encode("utf-16-le", "surrogatepass")) // 2
            sel_start = length
            sel_end = length
            raw = _attr(element, AX.kAXSelectedTextRangeAttribute)
            if raw is not None:
                try:
                    ok, rng = AX.AXValueGetValue(
                        raw, AX.kAXValueCFRangeType, None
                    )
                    if ok and isinstance(rng, (tuple, list)) and len(rng) == 2:
                        loc = max(0, min(int(rng[0]), full_length))
                        sel_len = max(0, int(rng[1]))
                        abs_end = min(full_length, loc + sel_len)
                        sel_start = max(0, min(length, loc - prefix_len))
                        sel_end = max(sel_start, min(length, abs_end - prefix_len))
                except Exception:
                    pass
            return text, sel_start, sel_end
        except Exception:
            return None

    def live_pull(self) -> dict:
        """Initial handshake for an input session: read the Mac field as baseline."""
        focused = self._live_focus()
        state = self._read_live_state(focused)
        if state is None:
            if focused is None and self.axless_active():
                self._live_text = ""
                return {"ok": True, "text": "", "selStart": 0, "selEnd": 0}
            return {"ok": False}
        text, sel_start, sel_end = state
        self._live_text = text
        return {
            "ok": True,
            "text": text,
            "selStart": sel_start,
            "selEnd": sel_end,
        }

    def poll_live_state(self, focused=None) -> dict | None:
        """Read the Mac field for two-way sync and keep the delta baseline fresh."""
        state = self._read_live_state(focused)
        if state is None:
            return None
        text, sel_start, sel_end = state
        self._live_text = text
        return {
            "ok": True,
            "text": text,
            "selStart": sel_start,
            "selEnd": sel_end,
        }

    def live_text(self, text: str, sel_start=None, sel_end=None) -> None:
        if not isinstance(text, str):
            return
        focused = self._live_focus()
        if focused is None:
            if not self.axless_active():
                return
            if self._live_text is None:
                self._live_text = ""
            self._apply_live_text(text, None)
            return
        self._apply_live_text(text, focused)
        prefix_len = self._live_prefix_len(focused)
        self._apply_live_selection(focused, text, sel_start, sel_end, prefix_len)

    def live_commit(
        self, text: str, enter: bool = False, sel_start=None, sel_end=None
    ) -> None:
        if not isinstance(text, str):
            text = ""
        focused = self._live_focus()
        if focused is not None:
            self._apply_live_text(text, focused)
            prefix_len = self._live_prefix_len(focused)
            self._apply_live_selection(focused, text, sel_start, sel_end, prefix_len)
            if enter:
                self.key("return")
        elif self.axless_active():
            if self._live_text is None:
                self._live_text = ""
            self._apply_live_text(text, None)
            if enter:
                self.key("return")
        self._live_text = None

    def live_end(self) -> None:
        self._live_text = None

    @staticmethod
    def _attachment_remove_buttons(focused) -> list:
        """Find per-attachment remove buttons in Electron editors (e.g. Orca).

        Orca keeps uploaded attachments as separate chips above the editor.
        ``cmd+a`` + ``delete`` only clears the inline ``图片 #1`` placeholder
        and leaves the uploaded chip behind.  These chips expose an
        ``AXButton`` titled ``移除附件`` near the focused input.
        """
        if focused is None:
            return []
        try:
            from .focus_watch import _attr, element_frame

            element = focused[1]
            root = element
            for _ in range(6):
                parent = _attr(root, "AXParent")
                if parent is None:
                    break
                root = parent
            field_frame = element_frame(element)

            def near_field(button) -> bool:
                if field_frame is None:
                    return True
                frame = element_frame(button)
                if frame is None:
                    return False
                fx, fy, fw, fh = field_frame
                x, y, w, h = frame
                return (
                    fx - 80 <= x <= fx + fw + 80
                    and fy - 360 <= y <= fy + fh + 120
                )

            found = []

            def walk(node, depth=0) -> None:
                if depth > 10 or len(found) >= 64:
                    return
                role = _attr(node, "AXRole")
                title = _attr(node, "AXTitle") or ""
                desc = _attr(node, "AXDescription") or ""
                if role == "AXButton" and any(
                    token in title or token in desc
                    for token in ("移除附件", "删除附件", "Remove attachment")
                ) and near_field(node):
                    found.append(node)
                    return
                for child in (_attr(node, "AXChildren") or [])[:160]:
                    walk(child, depth + 1)

            walk(root)
            found.sort(key=lambda e: (element_frame(e) or (0.0, 0.0, 0.0, 0.0))[0])
            return found
        except Exception:
            return []

    def clear_live_attachments(self) -> dict:
        """Delete attachments in the focused Mac field while keeping typed text.

        The phone uses this when the user taps 清除 on the attachment preview
        strip.  We remove Electron attachment chips through their AX buttons
        as well as clearing inline placeholder tokens in plain rich editors,
        then restore any typed text that followed the attachments.
        """
        focused = self._live_focus()
        if focused is None:
            return {
                "ok": False,
                "error": "电脑当前没有聚焦的可编辑输入框，未清除电脑上的附件",
            }
        raw = self._live_value(focused[1])
        if not isinstance(raw, str):
            return {"ok": False, "error": "无法读取电脑输入框内容"}
        had_token = self._live_has_attachment(raw)
        removed_buttons = 0
        press_failed = False
        for _ in range(32):
            buttons = self._attachment_remove_buttons(focused)
            if not buttons:
                break
            err = AX.AXUIElementPerformAction(buttons[0], "AXPress")
            if err != 0:
                log.warning("attachment remove button press failed: %s", err)
                press_failed = True
                break
            removed_buttons += 1
            time.sleep(0.16)
        if press_failed:
            return {"ok": False, "error": "电脑上的附件没有清掉，请再试一次"}
        if not had_token and removed_buttons == 0:
            state = self._read_live_state(focused)
            if state is not None:
                self._live_text = state[0]
            return {"ok": True, "cleared": False}
        _, suffix = self._split_live_value(raw)
        self.key("cmd+a")
        time.sleep(0.06)
        self.key("delete")
        time.sleep(0.18)
        if suffix:
            self._live_paste(suffix, select_all=False)
            time.sleep(0.15)
        after_raw = self._live_value(focused[1])
        leftover_buttons = self._attachment_remove_buttons(focused)
        if (
            not isinstance(after_raw, str)
            or self._live_has_attachment(after_raw)
            or leftover_buttons
        ):
            log.warning(
                "clear live attachments failed: before=%r after=%r buttons=%d",
                raw[:160],
                after_raw[:160] if isinstance(after_raw, str) else after_raw,
                len(leftover_buttons),
            )
            return {"ok": False, "error": "电脑上的附件没有清掉，请再试一次"}
        state = self._read_live_state(focused)
        if state is not None:
            text, sel_start, sel_end = state
            self._live_text = text
        else:
            text, sel_start, sel_end = suffix, len(suffix), len(suffix)
            self._live_text = None
        log.info(
            "live attachments cleared: suffix_len=%d buttons=%d",
            len(suffix), removed_buttons,
        )
        return {
            "ok": True,
            "cleared": True,
            "text": text,
            "selStart": sel_start,
            "selEnd": sel_end,
        }

    # --------------------------------------------------------------- gestures
    # Three-finger swipe directions -> default macOS shortcuts.
    # Fingers moving left = go to next space (Space on the right) = Ctrl+Right.
    _SWIPE_KEYS = {
        "up": "ctrl+up",
        "down": "ctrl+down",
        "left": "ctrl+right",
        "right": "ctrl+left",
    }

    def launchpad(self) -> None:
        """Toggle the macOS Launchpad / Applications browser.

        On macOS 26/27 Launchpad is an overlay hosted by the system; the only
        supported entry point is the private CoreDock notification sent by the
        small ``/System/Applications/Apps.app`` trampoline.  Launching that
        binary (or sending the notification directly) toggles the overlay
        without leaving a visible application process behind.
        """
        try:
            cf = ctypes.CDLL(
                "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
            )
            appsvc = ctypes.CDLL(
                "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"
            )
            cf.CFStringCreateWithCString.argtypes = [
                ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32
            ]
            cf.CFStringCreateWithCString.restype = ctypes.c_void_p
            cf.CFRelease.argtypes = [ctypes.c_void_p]
            appsvc.CoreDockSendNotification.argtypes = [ctypes.c_void_p, ctypes.c_int]
            appsvc.CoreDockSendNotification.restype = None
            ref = cf.CFStringCreateWithCString(
                None, b"com.apple.launchpad.toggle", 0x08000100
            )
            if ref:
                try:
                    appsvc.CoreDockSendNotification(ref, 0)
                finally:
                    cf.CFRelease(ref)
                return
        except Exception:
            log.exception("CoreDock launchpad notification failed")

        apps = Path("/System/Applications/Apps.app/Contents/MacOS/Apps")
        if apps.exists():
            try:
                subprocess.run([str(apps)], capture_output=True, timeout=2)
                return
            except Exception:
                log.exception("Apps.app launchpad trampoline failed")

        for bundle in ("com.apple.apps.launcher", "com.apple.launchpad.launcher"):
            try:
                r = subprocess.run(
                    ["/usr/bin/open", "-b", bundle],
                    capture_output=True, timeout=3,
                )
            except Exception:
                continue
            if r.returncode == 0:
                return

    @staticmethod
    def _launchpad_visible() -> bool:
        """True while the macOS 26/27 Apps/Launchpad overlay is on screen."""
        try:
            windows = Quartz.CGWindowListCopyWindowInfo(
                Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID
            )
            for w in windows:
                if (
                    w.get("kCGWindowOwnerName") == "Siri"
                    and w.get("kCGWindowLayer") == 23
                ):
                    b = w.get("kCGWindowBounds") or {}
                    width = float(b.get("Width", 0))
                    height = float(b.get("Height", 0))
                    if 500 <= width <= 1400 and 300 <= height <= 1000:
                        return True
        except Exception:
            return False
        return False

    def _launchpad_state(self) -> bool:
        now = time.monotonic()
        # Window visibility lags during the open/close animation; trust the
        # last requested state briefly, then re-sync from the actual overlay.
        if now - self._last_launchpad_toggle < 0.9:
            return self._launchpad_desired_open
        visible = self._launchpad_visible()
        self._launchpad_desired_open = visible
        return visible

    def _set_launchpad(self, open_it: bool) -> None:
        self._launchpad_desired_open = open_it
        self._last_launchpad_toggle = time.monotonic()
        self.launchpad()

    def pinch(self, direction: str) -> None:
        state = self._launchpad_state()
        if direction in ("in", "pinch", "close", ""):
            if not state:
                self._set_launchpad(True)
        elif direction in ("out", "open", "spread"):
            if state:
                self._set_launchpad(False)

    def gesture(
        self,
        name: str,
        direction: str = "",
        phase: str = "",
        axis: str = "",
        progress: object = None,
        velocity: object = None,
    ) -> None:
        if name == "pinch":
            self.pinch(direction)
            return
        if name != "swipe":
            return
        if phase in ("begin", "changed", "end", "cancel") and progress is not None:
            try:
                p = float(progress)
            except (TypeError, ValueError):
                p = 0.0
            try:
                v = float(velocity) if velocity is not None else 0.0
            except (TypeError, ValueError):
                v = 0.0
            if phase == "begin":
                ax = "v" if axis in ("y", "v", "vertical") else "h"
                self._swipe_begin(ax, p)
            elif phase == "changed":
                self._swipe_changed(p)
            elif phase == "end":
                self._swipe_finish(p, cancel=False, velocity=v)
            else:
                self._swipe_finish(p, cancel=True, velocity=0.0)
            return
        if direction in ("left", "right"):
            _SpaceSwitcher.switch(direction)
            return
        combo = self._SWIPE_KEYS.get(direction)
        if combo:
            self.key(combo)

    # --------------------------------------------------------------- dispatch
    def handle(self, msg: dict) -> None:
        kind = msg.get("type")
        if kind == "move":
            try:
                self.move(float(msg.get("dx", 0)), float(msg.get("dy", 0)))
            except (TypeError, ValueError):
                pass
        elif kind == "click":
            try:
                count = int(msg.get("count", 1) or 1)
            except (TypeError, ValueError):
                count = 1
            self.click(str(msg.get("button", "left")), count)
        elif kind == "down":
            self.mouse_down(str(msg.get("button", "left")))
        elif kind == "up":
            self.mouse_up(str(msg.get("button", "left")))
        elif kind == "scroll":
            try:
                self.scroll(float(msg.get("dy", 0)), float(msg.get("dx", 0)))
            except (TypeError, ValueError):
                pass
        elif kind == "zoom":
            try:
                self.zoom(float(msg.get("dy", 0)))
            except (TypeError, ValueError):
                pass
        elif kind == "gesture":
            self.gesture(
                str(msg.get("name", "")),
                str(msg.get("dir", "")),
                str(msg.get("phase", "")),
                str(msg.get("axis", "")),
                msg.get("progress"),
                msg.get("vel"),
            )
        elif kind == "key":
            self.key(str(msg.get("combo", "")), msg.get("count", 1))
        elif kind == "paste":
            text = msg.get("text", "")
            if isinstance(text, str) and text:
                self.paste(text, bool(msg.get("enter", False)))
        elif kind == "live_text":
            self.live_text(
                msg.get("text", ""), msg.get("selStart"), msg.get("selEnd")
            )
        elif kind == "live_commit":
            self.live_commit(
                msg.get("text", ""),
                bool(msg.get("enter", False)),
                msg.get("selStart"),
                msg.get("selEnd"),
            )
        elif kind == "live_end":
            self.live_end()
        elif kind == "release":
            self.release_all()
