"""macOS input control: mouse, scroll, keyboard and paste via Quartz CGEvent."""

from __future__ import annotations

import ctypes
import logging
import math
import plistlib
import shutil
import subprocess
import threading
import time
from pathlib import Path

import Quartz

log = logging.getLogger("pocketdeck")

_HELPER_SRC = Path(__file__).with_name("dockswipe_helper.m")
_HELPER_BIN = Path(__file__).with_name(".dockswipe_helper")
_helper_lock = threading.Lock()


def _ensure_dock_swipe_helper() -> Path | None:
    """Compile the native Dock-swipe helper once (and when its source changes)."""
    with _helper_lock:
        try:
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
        self._zoom_pan_rem_x = 0.0
        self._zoom_pan_rem_y = 0.0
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
        axis: str,
        origin: float,
        min_origin: float,
        max_origin: float,
        lo_edge: float,
        hi_edge: float,
        pos: float,
        delta: int,
        factor: float,
    ) -> tuple[float, float, bool]:
        """Apply edge panning for one axis; returns (new_pos, new_origin, changed)."""
        rem_attr = "_zoom_pan_rem_x" if axis == "x" else "_zoom_pan_rem_y"
        if delta == 0:
            return pos, origin, False
        target = pos + delta
        if lo_edge <= target <= hi_edge:
            setattr(self, rem_attr, 0.0)
            return target, origin, False

        if target < lo_edge:
            if origin <= min_origin:
                setattr(self, rem_attr, 0.0)
                return target, origin, False
            overflow = target - lo_edge  # negative screen px beyond edge
            cap = (min_origin - origin) * factor  # negative screen px to pan edge
            residual = getattr(self, rem_attr)
            if residual and overflow and (residual > 0) != (overflow > 0):
                residual = 0.0
            total = overflow + residual
            if total <= cap:
                leftover = total - cap
                setattr(self, rem_attr, 0.0)
                return lo_edge + leftover, min_origin, True
            new_origin_f = origin + total / factor
            new_origin = math.ceil(new_origin_f)
            new_origin = max(min_origin, min(max_origin, new_origin))
            if new_origin == min_origin:
                setattr(self, rem_attr, 0.0)
                return lo_edge, new_origin, True
            consumed = (new_origin - origin) * factor
            setattr(self, rem_attr, total - consumed)
            return lo_edge, new_origin, True

        # target > hi_edge
        if origin >= max_origin:
            setattr(self, rem_attr, 0.0)
            return target, origin, False
        overflow = target - hi_edge  # positive screen px beyond edge
        cap = (max_origin - origin) * factor  # positive screen px to pan edge
        residual = getattr(self, rem_attr)
        if residual and overflow and (residual > 0) != (overflow > 0):
            residual = 0.0
        total = overflow + residual
        if total >= cap:
            leftover = total - cap
            setattr(self, rem_attr, 0.0)
            return hi_edge + leftover, max_origin, True
        new_origin_f = origin + total / factor
        new_origin = math.floor(new_origin_f)
        new_origin = max(min_origin, min(max_origin, new_origin))
        if new_origin == max_origin:
            setattr(self, rem_attr, 0.0)
            return hi_edge, new_origin, True
        consumed = (new_origin - origin) * factor
        setattr(self, rem_attr, total - consumed)
        return hi_edge, new_origin, True

    def _zoom_edge_pan(
        self, x: float, y: float, ix: int, iy: int
    ) -> tuple[float, float, bool]:
        """When zoomed, pan the magnified viewport at the screen edge instead of
        letting the pointer cross into another display too early.

        Returns (new_x, new_y, zoomed). When zoomed is true the caller must not
        set mouse delta fields, because macOS would also edge-pan on them and
        double-pan against the SkyLight viewport update.
        """
        display = _AccessibilityZoom.display_at(x, y)
        if display is None:
            self._zoom_pan_rem_x = 0.0
            self._zoom_pan_rem_y = 0.0
            return x + ix, y + iy, False
        did, bx, by, bw, bh = display
        params = _AccessibilityZoom.parameters(did)
        if params is None:
            return x + ix, y + iy, False
        ox, oy, factor = params
        if factor <= 1.001:
            self._zoom_pan_rem_x = 0.0
            self._zoom_pan_rem_y = 0.0
            return x + ix, y + iy, False

        half_w = bw / (2.0 * factor)
        half_h = bh / (2.0 * factor)
        min_ox = math.ceil(bx + half_w)
        max_ox = math.floor(bx + bw - half_w)
        min_oy = math.ceil(by + half_h)
        max_oy = math.floor(by + bh - half_h)
        if min_ox > max_ox:
            min_ox = max_ox = math.floor(bx + bw / 2.0)
        if min_oy > max_oy:
            min_oy = max_oy = math.floor(by + bh / 2.0)

        x_max = bx + bw - 1.0
        y_max = by + bh - 1.0
        # Keep the pointer visibly inside the display while it is pinning at
        # an edge to pan the zoomed viewport; otherwise it disappears right at
        # the bezel and the user loses track of where the cursor is.
        margin_x = min(self.ZOOM_EDGE_MARGIN, bw / 4.0)
        margin_y = min(self.ZOOM_EDGE_MARGIN, bh / 4.0)
        nx, nox, x_changed = self._pan_axis(
            "x", ox, float(min_ox), float(max_ox),
            bx + margin_x, x_max - margin_x, x, ix, factor
        )
        ny, noy, y_changed = self._pan_axis(
            "y", oy, float(min_oy), float(max_oy),
            by + margin_y, y_max - margin_y, y, iy, factor
        )
        if x_changed or y_changed:
            _AccessibilityZoom.set_origin(did, nox, noy, factor)

        # If the final point is outside every active display (the outer edge
        # of the whole desktop), keep the pointer clamped to this display's
        # edge rather than letting it disappear into empty coordinate space.
        if _AccessibilityZoom.display_at(nx, ny) is None:
            if nx < bx or nx > x_max:
                nx = min(max(nx, bx), x_max)
                self._zoom_pan_rem_x = 0.0
            if ny < by or ny > y_max:
                ny = min(max(ny, by), y_max)
                self._zoom_pan_rem_y = 0.0
        return nx, ny, True

    def move(self, dx: float, dy: float) -> None:
        dx = max(-self.MAX_STEP, min(self.MAX_STEP, float(dx)))
        dy = max(-self.MAX_STEP, min(self.MAX_STEP, float(dy)))
        with self._lock:
            self._pending_x += dx
            self._pending_y += dy
            ix = int(self._pending_x)
            iy = int(self._pending_y)
            if ix == 0 and iy == 0:
                return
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

    def click(self, button: str = "left", count: int = 1) -> None:
        count = max(1, min(3, int(count)))
        with self._lock:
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
    def key(self, combo: str) -> None:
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
        with self._lock:
            self._send_key_events(code, flags, mod_codes)

    def paste(self, text: str, enter: bool = False) -> None:
        """Set clipboard, press Cmd+V, then restore the old clipboard."""
        text = str(text)
        old: str | None = None
        try:
            r = subprocess.run(["pbpaste"], capture_output=True, timeout=1)
            old = r.stdout.decode("utf-8", errors="replace")
        except Exception:
            old = None
        try:
            subprocess.run(
                ["pbcopy"], input=text.encode("utf-8"), timeout=2, check=True
            )
        except Exception:
            return
        time.sleep(0.05)
        self.key("cmd+v")
        if enter:
            time.sleep(0.12)
            self.key("return")
        if old is not None:
            def restore() -> None:
                time.sleep(0.6)
                try:
                    subprocess.run(
                        ["pbcopy"], input=old.encode("utf-8"), timeout=2
                    )
                except Exception:
                    pass

            threading.Thread(target=restore, daemon=True).start()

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
            self.key(str(msg.get("combo", "")))
        elif kind == "paste":
            text = msg.get("text", "")
            if isinstance(text, str) and text:
                self.paste(text, bool(msg.get("enter", False)))
        elif kind == "release":
            self.release_all()
