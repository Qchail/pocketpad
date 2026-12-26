"""Render a URL as a scannable QR code directly in the terminal."""

from __future__ import annotations


_FG = {0: "37", 1: "30"}  # light / dark foreground
_BG = {0: "47", 1: "40"}  # light / dark background
_RESET = "\x1b[0m"


def render_terminal_qr(text: str, *, border: int = 2) -> str:
    """Return an ANSI half-block QR code for *text*.

    Uses explicit black/white ANSI colours so it scans on both light and dark
    terminal themes. Two QR rows share one text row via the '▀' half block.
    """
    import segno

    qr = segno.make(text, error="m")
    matrix = [list(r) for r in qr.matrix]
    width = len(matrix) + 2 * border
    blank = [0] * width
    rows = [blank[:] for _ in range(border)]
    rows += [[0] * border + r + [0] * border for r in matrix]
    rows += [blank[:] for _ in range(border)]
    if len(rows) % 2:
        rows.append(blank[:])

    lines: list[str] = []
    for y in range(0, len(rows), 2):
        top, bottom = rows[y], rows[y + 1]
        parts: list[str] = []
        for t, b in zip(top, bottom):
            parts.append(f"\x1b[{_FG[t]};{_BG[b]}m\u2580")
        lines.append("".join(parts) + _RESET)
    return "\n".join(lines)
