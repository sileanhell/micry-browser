"""Configuration, platform detection and paths for micrybrowser."""

from __future__ import annotations

import json
import os
import platform
import sys
from pathlib import Path
from typing import Any

MANIFEST_TIMEOUT = 15
# Abort a download that receives no data for this long (the total time is unbounded).
DOWNLOAD_IDLE_TIMEOUT = 60


# Playwright switches that page scripts can observe (bot-detector.rebrowser.net):
# --disable-popup-blocking lets a script open popups without a user gesture, and
# --disable-ipc-flooding-protection lets more than 200 history.replaceState() calls
# per 10 s through. Playwright's own evaluate() runs with a user gesture, so popups
# it opens are not blocked.
_DETECTABLE_DEFAULT_ARGS = ["--enable-automation", "--disable-popup-blocking", "--disable-ipc-flooding-protection"]


# Without a usable GPU (servers, VMs) Playwright's --enable-unsafe-swiftshader is the
# only way to get WebGL on Linux. Windows renders on WARP (Direct3D 11) instead,
# which matches the D3D11 GPUs the WebGL preset reports, so the switch (SwiftShader
# takes precedence over WARP) is dropped there.
def ignore_default_args(platform_key: str) -> list[str]:
    if platform_key.startswith("windows"):
        return [*_DETECTABLE_DEFAULT_ARGS, "--enable-unsafe-swiftshader"]
    return list(_DETECTABLE_DEFAULT_ARGS)


# Overrides Playwright's --disable-features list with the same set minus
# MediaRouter (Fingerprint's bot detection treats a disabled MediaRouter as a bot
# signal) and ThirdPartyStoragePartitioning (with partitioning off, a cross-site
# iframe can read first-party storage, which a page can test for).
SUNBROWSER_DISABLED_FEATURES = ",".join(
    [
        "AvoidUnnecessaryBeforeUnloadCheckSync",
        "DestroyProfileOnBrowserClose",
        "HttpsUpgrades",
        "HttpsFirstBalancedModeAutoEnable",
        "LensOverlay",
        "PaintHolding",
        "SuppressFullscreenFromUnfocusedView",
        "AvoidCorsURLLoaderRestartOnRedirect",
        "TcpPortRandomizationWin",
        "OptimizationHints",
        "NetworkTimeServiceQuerying",
        "AimEnabled",
        "PreconnectToSearch",
        "msForceBrowserSignIn",
        "msEdgeUpdateLaunchServicesPreferredVersion",
    ]
)


def playwright_enabled_features() -> str:
    """Playwright's --enable-features list. Chromium honours only the last
    --enable-features, so it is repeated in our args: features a caller enables
    are then merged into it instead of replacing it (see merge_args)."""
    features = [] if os.environ.get("PLAYWRIGHT_LEGACY_SCREENSHOT") else ["CDPScreenshotNewSurface"]
    return ",".join([*features, "SkipListAccountsWithoutGaiaCookies"])

_PLATFORMS = {
    ("Windows", "amd64"): "windows-x64",
    ("Windows", "x86_64"): "windows-x64",
    ("Windows", "x86"): "windows-x86",
    ("Windows", "i386"): "windows-x86",
    ("Windows", "i686"): "windows-x86",
    ("Linux", "x86_64"): "linux-x64",
    ("Linux", "amd64"): "linux-x64",
}


def get_platform_key() -> str:
    override = os.environ.get("MICRYBROWSER_PLATFORM")
    if override and override in set(_PLATFORMS.values()):
        return override
    system = platform.system()
    machine = platform.machine().lower()
    key = _PLATFORMS.get((system, machine))
    if key is None and system == "Windows":
        # 32-bit Python on 64-bit Windows reports AMD64 from platform.machine().
        key = "windows-x64" if sys.maxsize > 2**32 else "windows-x86"
    if key is None:
        raise RuntimeError(
            f"Unsupported platform: {system} {machine}. "
            f"Supported SunBrowser platforms: {', '.join(sorted(set(_PLATFORMS.values())))}"
        )
    return key


def get_manifest_url(manifest_url: str | None = None) -> str | None:
    return manifest_url or os.environ.get("MICRYBROWSER_MANIFEST_URL") or None


def get_manifest_path(manifest_path: str | os.PathLike[str] | None = None) -> Path | None:
    value = manifest_path or os.environ.get("MICRYBROWSER_MANIFEST_PATH")
    return Path(value) if value else None


def get_entry_dir() -> Path:
    """Directory of the program being run: the entry script, or the executable for
    frozen apps (PyInstaller, cx_Freeze, Nuitka). Tools started from the Python
    installation (``python -m pytest``, console-script launchers), interactive
    sessions and ``python -c`` use the working directory instead."""
    main = sys.modules.get("__main__")
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    if hasattr(main, "__compiled__"):  # Nuitka; its __file__ may point into a temp dir
        return Path(sys.argv[0]).resolve().parent
    main_file = getattr(main, "__file__", None)
    if not main_file:
        return Path.cwd()
    script = Path(main_file).resolve()
    installs = {Path(p).resolve() for p in (sys.prefix, sys.base_prefix, sys.exec_prefix)}
    if any(prefix == script or prefix in script.parents for prefix in installs):
        return Path.cwd()
    return script.parent


def get_cache_dir(cache_dir: str | os.PathLike[str] | None = None) -> Path:
    """SunBrowser downloads go to ``.sunbrowser/`` next to the program unless overridden."""
    value = cache_dir or os.environ.get("MICRYBROWSER_CACHE_DIR")
    if value:
        return Path(value)
    return get_entry_dir() / ".sunbrowser"


def get_binary_dir(platform_key: str, kernel: str, release: str, cache_dir: str | os.PathLike[str] | None = None) -> Path:
    return get_cache_dir(cache_dir) / "browsers" / platform_key / f"{kernel}-{release}"


def get_download_cache_dir(cache_dir: str | os.PathLike[str] | None = None) -> Path:
    return get_cache_dir(cache_dir) / "downloads"


def get_executable_relative_path(platform_key: str) -> Path:
    return Path("SunBrowser.exe") if platform_key.startswith("windows") else Path("SunBrowser")


def get_executable_path(directory: str | os.PathLike[str], platform_key: str) -> Path:
    return Path(directory) / get_executable_relative_path(platform_key)


def get_local_binary_override() -> str | None:
    return os.environ.get("MICRYBROWSER_BINARY_PATH") or None


def normalize_requested_version(version: str | None = None) -> str | None:
    raw = version if version is not None else os.environ.get("MICRYBROWSER_VERSION")
    if raw is None:
        return None
    value = raw.strip()
    return value or None


def read_json_file(path: str | os.PathLike[str]) -> dict[str, Any]:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)
