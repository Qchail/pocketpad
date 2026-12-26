"""Watch macOS focus and detect when a text input gets focused."""

from __future__ import annotations

import logging
from typing import Any

from AppKit import NSWorkspace
import ApplicationServices as AX
import Quartz

log = logging.getLogger("pocketdeck.focus")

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
    if role in _TEXT_ROLES:
        return True
    return _attr(element, "AXEditable") is True


def focused_editable() -> tuple[int, Any] | None:
    """Return (frontmost pid, focused AX element) if it is a text input."""
    try:
        if not AX.AXIsProcessTrusted():
            return None
    except Exception:
        return None
    try:
        app = NSWorkspace.sharedWorkspace().frontmostApplication()
        if app is None:
            return None
        pid = int(app.processIdentifier())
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
    pos = cursor_position()
    if pos is None:
        return False
    return editable_at(*pos)
