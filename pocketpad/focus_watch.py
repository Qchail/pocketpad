"""Watch macOS focus and detect when a text input gets focused."""

from __future__ import annotations

import logging
import math
import os
from typing import Any

import ApplicationServices as AX
import Quartz

log = logging.getLogger("pocketpad.focus")

_TEXT_ROLES = {
    AX.kAXTextFieldRole if hasattr(AX, "kAXTextFieldRole") else "AXTextField",
    "AXTextArea",
    "AXComboBox",
    "AXSearchField",
}

_AX_TIMEOUT = 0.35


def _attr(element: Any, name: str) -> Any | None:
    try:
        err, value = AX.AXUIElementCopyAttributeValue(element, name, None)
        return value if err == 0 else None
    except Exception:
        return None


def _element_is_editable(element: Any) -> bool:
    role = _attr(element, AX.kAXRoleAttribute)
    editable = _attr(element, "AXEditable")
    if editable is True:
        return True
    if editable is False:
        return False
    if role not in _TEXT_ROLES:
        return False
    # Finder (and Open/Save file lists) expose file and folder name labels as
    # AXTextField with AXFilename/AXURL, even though clicking the label only
    # selects the file. Treat them as editable only while actually renaming.
    if _attr(element, "AXFilename") is not None or _attr(element, "AXURL") is not None:
        return _attr(element, "AXFocused") is True
    # Some native text views (e.g. Electron/Orca chat textarea) don't expose
    # AXEditable at all, but their role is AXTextArea; trust the role.
    return True


def _frontmost_pid() -> int | None:
    """Find the frontmost app pid without relying on NSWorkspace caching.

    NSWorkspace.frontmostApplication() only updates when the main thread's
    NSRunLoop runs; the server's asyncio loop never pumps it, so a long-lived
    process sees a frozen value. AXFrontmost reflects the live state, so probe
    on-screen window owners for the one application whose AXFrontmost is true.
    """
    try:
        windows = Quartz.CGWindowListCopyWindowInfo(
            Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID
        )
    except Exception:
        windows = []
    pids: list[int] = []
    normal_layer_pids: list[int] = []
    own_pid = os.getpid()
    seen: set[int] = set()
    for win in windows or []:
        try:
            pid = int(win.get(Quartz.kCGWindowOwnerPID))
        except (TypeError, ValueError):
            continue
        if pid == own_pid:
            continue
        if pid not in seen:
            seen.add(pid)
            pids.append(pid)
        try:
            layer = int(win.get(Quartz.kCGWindowLayer, 0))
        except (TypeError, ValueError):
            layer = 0
        # Status-bar / floating IME panels (e.g. Chatterfly, layer 2^31-19)
        # also report AXFrontmost=True; prefer normal app windows (layer 0).
        if layer == 0 and pid not in normal_layer_pids:
            normal_layer_pids.append(pid)
    for pid in normal_layer_pids + [p for p in pids if p not in normal_layer_pids]:
        try:
            app = AX.AXUIElementCreateApplication(pid)
            try:
                AX.AXUIElementSetMessagingTimeout(app, 0.12)
            except Exception:
                pass
            err, front = AX.AXUIElementCopyAttributeValue(app, "AXFrontmost", None)
            if err == 0 and front:
                return pid
        except Exception:
            continue
    return None


def focused_editable(pid: int | None = None) -> tuple[int, Any] | None:
    """Return (pid, focused AX element) if it is a text input.

    When pid is omitted, uses the frontmost application.
    """
    try:
        if not AX.AXIsProcessTrusted():
            return None
    except Exception:
        return None
    try:
        if pid is None:
            pid = _frontmost_pid()
            if pid is None:
                return None
        ax_app = AX.AXUIElementCreateApplication(pid)
        try:
            AX.AXUIElementSetMessagingTimeout(ax_app, _AX_TIMEOUT)
        except Exception:
            pass
        err, element = AX.AXUIElementCopyAttributeValue(
            ax_app, AX.kAXFocusedUIElementAttribute, None
        )
        if err != 0 or element is None:
            return None
        if _element_is_editable(element):
            return pid, element
        return None
    except Exception:
        return None


_CONTROL_ROLES = {
    "AXButton",
    "AXCheckBox",
    "AXRadioButton",
    "AXPopUpButton",
    "AXMenuButton",
    "AXMenuItem",
    "AXLink",
    "AXSlider",
    "AXScrollBar",
    "AXTabGroup",
    "AXToolbar",
}


def is_control_role(role: str | None) -> bool:
    return role in _CONTROL_ROLES


def element_frame(element: Any) -> tuple[float, float, float, float] | None:
    """Return (x, y, width, height) for an AX element, if available."""
    if element is None:
        return None
    try:
        perr, pos = AX.AXUIElementCopyAttributeValue(element, "AXPosition", None)
        serr, size = AX.AXUIElementCopyAttributeValue(element, "AXSize", None)
        if perr != 0 or serr != 0 or pos is None or size is None:
            return None
        okp, point = AX.AXValueGetValue(pos, AX.kAXValueCGPointType, None)
        oks, sz = AX.AXValueGetValue(size, AX.kAXValueCGSizeType, None)
        if not okp or not oks:
            return None
        x, y = float(point.x), float(point.y)
        w, h = float(sz.width), float(sz.height)
        if not all(math.isfinite(v) for v in (x, y, w, h)):
            return None
        if w < 0 or h < 0:
            return None
        return x, y, w, h
    except Exception:
        return None


def point_in_element(element: Any, x: float, y: float, pad: float = 0.0) -> bool:
    frame = element_frame(element)
    if frame is None:
        return False
    ex, ey, ew, eh = frame
    if ew <= 0 or eh <= 0:
        return False
    return ex - pad <= x <= ex + ew + pad and ey - pad <= y <= ey + eh + pad


def is_hidden_element(element: Any) -> bool:
    """True when an AX element has no visible on-screen frame.

    Electron/xterm.js terminals keep focus on an off-screen, zero-size helper
    textarea. Its AX frame cannot be used to verify the click position, so we
    identify that case explicitly instead of trusting the bounds.
    """
    frame = element_frame(element)
    if frame is None:
        return True
    x, y, w, h = frame
    if w < 2 or h < 2:
        return True
    return x + w <= 0 or y + h <= 0


def cursor_target() -> tuple[bool, str | None, int | None]:
    """Hit-test the element under the cursor.

    Returns (is_editable, hit_role, hit_pid).
    """
    pos = cursor_position()
    if pos is None:
        return False, None, None
    try:
        system = AX.AXUIElementCreateSystemWide()
        try:
            AX.AXUIElementSetMessagingTimeout(system, _AX_TIMEOUT)
        except Exception:
            pass
        err, element = AX.AXUIElementCopyElementAtPosition(system, pos[0], pos[1], None)
        if err != 0 or element is None:
            return False, None, None
        pid: int | None = None
        try:
            perr, ppid = AX.AXUIElementGetPid(element, None)
            if perr == 0:
                pid = int(ppid)
        except Exception:
            pass
        hit_role = _attr(element, AX.kAXRoleAttribute)
        cur = element
        for _ in range(8):
            if cur is None:
                break
            if _element_is_editable(cur):
                return True, hit_role, pid
            cur = _attr(cur, AX.kAXParentAttribute)
        return False, hit_role, pid
    except Exception:
        return False, None, None


def cursor_position() -> tuple[float, float] | None:
    try:
        p = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
        return float(p.x), float(p.y)
    except Exception:
        return None


def editable_at(x: float, y: float) -> bool:
    """True if the element under the screen point is a text input."""
    try:
        system = AX.AXUIElementCreateSystemWide()
        try:
            AX.AXUIElementSetMessagingTimeout(system, _AX_TIMEOUT)
        except Exception:
            pass
        err, element = AX.AXUIElementCopyElementAtPosition(system, x, y, None)
        if err != 0 or element is None:
            return False
        for _ in range(8):
            if element is None:
                break
            if _element_is_editable(element):
                return True
            element = _attr(element, AX.kAXParentAttribute)
        return False
    except Exception:
        return False


def editable_under_cursor() -> bool:
    return cursor_target()[0]
