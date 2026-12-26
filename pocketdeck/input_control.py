"""macOS input control: mouse, scroll, keyboard and paste via Quartz CGEvent."""

from __future__ import annotations

import ctypes
import plistlib
import subprocess
import threading
import time

import Quartz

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
            target = None
            for d in displays:
                if d.get("Display Identifier") != uuid:
                    continue
                target = d
                break
            if target is None and len(displays) == 1:
                target = displays[0]
            if target is None:
                # fall back to the display whose current space matches the active one
                for d in displays:
                    if d.get("Spaces") and len(d["Spaces"]) > 1:
                        target = d
                        break
            if target is None:
                return False
            did = target.get("Display Identifier")
            if not did:
                return False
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

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending_x = 0.0
        self._pending_y = 0.0
        self._left_down = False
        self._right_down = False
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

    # ------------------------------------------------------------------ mouse
    def _position(self) -> tuple[float, float]:
        p = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
        return float(p.x), float(p.y)

    def _post_mouse(
        self, etype: int, button: int, x: float, y: float, clicks: int = 1
    ) -> None:
        ev = Quartz.CGEventCreateMouseEvent(None, etype, (x, y), button)
        if etype in _CLICK_DOWN or etype in _CLICK_UP:
            Quartz.CGEventSetIntegerValueField(
                ev, Quartz.kCGMouseEventClickState, clicks
            )
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)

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
            nx, ny = x + ix, y + iy
            if self._left_down:
                self._post_mouse(
                    Quartz.kCGEventLeftMouseDragged, Quartz.kCGMouseButtonLeft, nx, ny
                )
            elif self._right_down:
                self._post_mouse(
                    Quartz.kCGEventRightMouseDragged, Quartz.kCGMouseButtonRight, nx, ny
                )
            else:
                self._post_mouse(
                    Quartz.kCGEventMouseMoved, Quartz.kCGMouseButtonLeft, nx, ny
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
        """Cmd + wheel: zooms in most macOS apps and browsers."""
        v = max(-300, min(300, int(round(float(dy) * 2))))
        if v == 0:
            return
        with self._lock:
            ev = Quartz.CGEventCreateScrollWheelEvent(
                None, Quartz.kCGScrollEventUnitPixel, 1, v
            )
            Quartz.CGEventSetFlags(ev, Quartz.kCGEventFlagMaskCommand)
            Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev)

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
            # Press real modifier keys so the system tracks their state, then
            # release them explicitly afterwards (setting only event flags can
            # leave e.g. Control visually stuck, turning later clicks into
            # Control-click = right click).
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

    def gesture(self, name: str, direction: str = "") -> None:
        if name == "swipe":
            if direction in ("left", "right") and _SpaceSwitcher.switch(direction):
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
            self.gesture(str(msg.get("name", "")), str(msg.get("dir", "")))
        elif kind == "key":
            self.key(str(msg.get("combo", "")))
        elif kind == "paste":
            text = msg.get("text", "")
            if isinstance(text, str) and text:
                self.paste(text, bool(msg.get("enter", False)))
        elif kind == "release":
            self.release_all()
