"""micrybrowser — stealth wrapper around AdsPower SunBrowser for Playwright."""

from __future__ import annotations

from .browser import (
    build_context_kwargs,
    build_launch_options,
    humanize_browser,
    humanize_browser_async,
    launch,
    launch_async,
    launch_context,
    launch_context_async,
    launch_persistent_context,
    launch_persistent_context_async,
)
from .config import get_platform_key
from .download import binary_info, clear_cache, ensure_binary, load_manifest, resolve_binary, select_entry
from .sunbrowser import (
    build_accept_language,
    build_user_agent,
    custom_base64_decode,
    custom_base64_encode,
    resolve_fingerprint,
    resolve_languages,
)
from ._version import __version__

__all__ = [
    "launch",
    "launch_async",
    "launch_context",
    "launch_context_async",
    "launch_persistent_context",
    "launch_persistent_context_async",
    "build_launch_options",
    "build_context_kwargs",
    "humanize_browser",
    "humanize_browser_async",
    "ensure_binary",
    "resolve_binary",
    "binary_info",
    "clear_cache",
    "load_manifest",
    "select_entry",
    "get_platform_key",
    "custom_base64_encode",
    "custom_base64_decode",
    "build_user_agent",
    "build_accept_language",
    "resolve_languages",
    "resolve_fingerprint",
    "__version__",
]
