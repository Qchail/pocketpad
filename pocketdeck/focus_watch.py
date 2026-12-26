"""Watch macOS focus and detect when a text input gets focused."""

from __future__ import annotations

import logging
from typing import Any

from AppKit import NSWorkspace
import ApplicationServices as AX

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
        role = _attr(element, AX.kAXRoleAttribute)
        if role in _TEXT_ROLES:
            return pid, element
        # Some custom/embedded editors expose role AXGroup with AXEditable=true.
        editable = _attr(element, "AXEditable")
        if editable is True:
            return pid, element
        return None
    except Exception:
        return None
