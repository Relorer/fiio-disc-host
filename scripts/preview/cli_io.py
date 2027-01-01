"""Keep preview CLI output safe on non-UTF-8 Windows consoles.

Redirected stdout/stderr on Windows runners default to the legacy ANSI code
page (cp1252), which cannot encode Cyrillic or CJK font diagnostics.  CLI
entry points call configure_stdio() so unencodable characters are escaped
(\\uXXXX) instead of raising UnicodeEncodeError.  With PYTHONUTF8=1 in CI the
streams are already UTF-8 and the text is printed unchanged.
"""
from __future__ import annotations

import sys


def configure_stdio() -> None:
    """Escape characters the current stdout/stderr encoding cannot represent."""
    for stream in (sys.stdout, sys.stderr):
        if stream is None:
            continue
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(errors="backslashreplace")
        except (OSError, ValueError):
            pass
