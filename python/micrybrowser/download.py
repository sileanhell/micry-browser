"""Manifest fetching, binary download, cache and verification for SunBrowser."""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import shutil
import socket
import stat
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Callable

from ._manifest import MANIFEST as BUNDLED_MANIFEST
from ._version import __version__ as WRAPPER_VERSION
from .default_extension import ensure_google_docs_offline
from .config import (
    DOWNLOAD_IDLE_TIMEOUT,
    MANIFEST_TIMEOUT,
    get_binary_dir,
    get_cache_dir,
    get_download_cache_dir,
    get_executable_path,
    get_local_binary_override,
    get_manifest_path,
    get_manifest_url,
    get_platform_key,
    normalize_requested_version,
    read_json_file,
)

_manifest_cache: dict[str, dict[str, Any]] = {}


class BinaryVerificationError(RuntimeError):
    """A downloaded SunBrowser archive failed MD5 verification."""


def _fetch_manifest_url(url: str) -> dict[str, Any]:
    req = urllib.request.Request(
        url,
        headers={"User-Agent": f"micrybrowser/{WRAPPER_VERSION}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=MANIFEST_TIMEOUT) as resp:
        data = json.load(resp)
    if not isinstance(data, dict) or not isinstance(data.get("platforms"), dict):
        raise RuntimeError(f"Invalid manifest from {url}: missing platforms")
    return data


def load_manifest(
    manifest_url: str | None = None,
    manifest_path: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Explicit manifest path, then explicit URL, then the manifest bundled with the package."""
    local_path = get_manifest_path(manifest_path)
    if local_path is not None:
        return read_json_file(local_path)
    url = get_manifest_url(manifest_url)
    if url is None:
        return BUNDLED_MANIFEST
    cached = _manifest_cache.get(url)
    if cached is None:
        cached = _manifest_cache[url] = _fetch_manifest_url(url)
    return cached


def select_entry(
    manifest: dict[str, Any],
    platform_key: str,
    requested_version: str | None = None,
) -> dict[str, Any]:
    entry = (manifest.get("platforms") or {}).get(platform_key)
    if not entry:
        raise RuntimeError(f"Manifest has no SunBrowser build for {platform_key}")
    pin = normalize_requested_version(requested_version)
    if not pin:
        return entry
    if pin in (str(entry.get("kernel")), str(entry.get("release")), str(entry.get("chrome_version"))):
        return entry
    raise RuntimeError(
        f"Requested SunBrowser version {pin} is not available for {platform_key} "
        f"(manifest has kernel {entry.get('kernel')}, release {entry.get('release')})"
    )


def _md5_file(path: Path) -> str:
    digest = hashlib.md5()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest().lower()


def _marker_path(install_dir: Path) -> Path:
    return install_dir / ".micrybrowser-complete"


def _is_installed(install_dir: Path, entry: dict[str, Any], platform_key: str) -> bool:
    try:
        exe = get_executable_path(install_dir, platform_key)
        if not exe.is_file():
            return False
        if os.name == "posix" and not os.access(exe, os.X_OK):
            return False
        marker = _marker_path(install_dir).read_text(encoding="utf-8").strip().lower()
        return marker == str(entry["md5"]).lower()
    except OSError:
        return False


_DOWNLOAD_ATTEMPTS = 3
_LOCK_STALE = 60.0
_LOCK_HEARTBEAT = 15.0
_LOCK_POLL = 1.0
# Windows: give up after this many polls that cannot create the lock (PermissionError).
_LOCK_MAX_DENIED = 30
_UNUSED_BUILD_TTL = 30 * 24 * 3600
_LEFTOVER_TTL = 24 * 3600


def _download_to_part(url: str, part: Path) -> None:
    """Download ``url`` into ``part``, continuing a previous partial file when the
    server honours ranges. Aborts when no data arrives for DOWNLOAD_IDLE_TIMEOUT."""
    offset = part.stat().st_size if part.exists() else 0
    headers = {"User-Agent": f"micrybrowser/{WRAPPER_VERSION}"}
    if offset:
        headers["Range"] = f"bytes={offset}-"
    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=DOWNLOAD_IDLE_TIMEOUT)
    except urllib.error.HTTPError as exc:
        if exc.code == 416:
            return  # the partial file already holds the whole archive; the MD5 check decides
        raise
    with resp:
        resumed = offset > 0 and resp.status == 206
        with part.open("ab" if resumed else "wb") as out:
            shutil.copyfileobj(resp, out, length=1024 * 1024)


def _download_archive(entry: dict[str, Any], cache_dir: str | os.PathLike[str] | None) -> Path:
    download_dir = get_download_cache_dir(cache_dir)
    download_dir.mkdir(parents=True, exist_ok=True)
    md5 = str(entry["md5"]).lower()
    archive = download_dir / f"{md5}.zip"
    part = archive.with_name(archive.name + ".part")
    # A verified archive survives a failed extraction; reuse it.
    if archive.is_file() and _md5_file(archive) == md5:
        return archive
    last_error: Exception | None = None
    for attempt in range(1, _DOWNLOAD_ATTEMPTS + 1):
        try:
            _download_to_part(str(entry["url"]), part)
        except (OSError, http.client.HTTPException) as exc:  # network errors, timeouts, truncated bodies
            last_error = exc
            if attempt < _DOWNLOAD_ATTEMPTS:
                time.sleep(2 * attempt)
            continue
        actual = _md5_file(part)
        if actual == md5:
            os.replace(part, archive)
            return archive
        part.unlink()
        last_error = BinaryVerificationError(f"SunBrowser archive MD5 mismatch: expected {md5}, got {actual}")
    assert last_error is not None
    raise last_error


def _should_be_executable(name: str, mode: int) -> bool:
    if mode and (mode & 0o111):
        return True
    normalized = name.replace("\\", "/")
    if normalized.endswith(".exe"):
        return True
    if normalized.endswith(".so") or ".so." in normalized:
        return True
    if normalized in ("SunBrowser", "chromedriver", "chrome_crashpad_handler"):
        return True
    return False


def _extract_zip(zip_path: Path, dest_dir: Path) -> None:
    dest_root = dest_dir.resolve()
    dest_dir.mkdir(parents=True, exist_ok=True)
    deferred_symlinks: list[tuple[Path, str]] = []
    with zipfile.ZipFile(zip_path) as zf:
        for info in zf.infolist():
            name = info.filename
            if not name:
                continue
            target = (dest_dir / name).resolve()
            if target != dest_root and dest_root not in target.parents:
                raise RuntimeError(f"Zip slip detected: {name}")
            mode = (info.external_attr >> 16) & 0xFFFF
            file_type = stat.S_IFMT(mode)
            if info.is_dir() or file_type == stat.S_IFDIR:
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if file_type == stat.S_IFLNK:
                link_target = zf.read(info).decode("utf-8")
                resolved_link = (target.parent / link_target).resolve()
                if resolved_link != dest_root and dest_root not in resolved_link.parents:
                    raise RuntimeError(f"Zip symlink escapes the archive: {name} -> {link_target}")
                if target.exists() or target.is_symlink():
                    target.unlink()
                try:
                    os.symlink(link_target, target)
                except (OSError, NotImplementedError):
                    deferred_symlinks.append((target, link_target))
                continue
            with zf.open(info) as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=1024 * 1024)
            if os.name == "posix":
                perm = mode & 0o777
                if not perm:
                    perm = 0o755 if _should_be_executable(name, mode) else 0o644
                try:
                    os.chmod(target, perm)
                except OSError:
                    pass
    # Windows fallback for symlinks: copy the resolved target after extraction.
    for target, link_target in deferred_symlinks:
        resolved = (target.parent / link_target).resolve()
        try:
            if resolved.is_dir():
                shutil.copytree(resolved, target, dirs_exist_ok=True)
            elif resolved.is_file():
                shutil.copy2(resolved, target)
        except OSError:
            pass


def _install_from_archive(archive: Path, entry: dict[str, Any], platform_key: str, final_dir: Path) -> None:
    final_dir.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix=".extract-", dir=final_dir.parent))
    try:
        _extract_zip(archive, tmp_dir)
        if final_dir.exists():
            shutil.rmtree(final_dir, ignore_errors=True)
        try:
            os.replace(tmp_dir, final_dir)
        except OSError:
            shutil.copytree(tmp_dir, final_dir, dirs_exist_ok=True)
            shutil.rmtree(tmp_dir, ignore_errors=True)
        exe = get_executable_path(final_dir, platform_key)
        if os.name == "posix":
            try:
                exe.chmod(exe.stat().st_mode | 0o755)
            except OSError:
                pass
        # The marker goes last: a directory without it is never treated as installed.
        _marker_path(final_dir).write_text(str(entry["md5"]).lower(), encoding="utf-8")
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        # os.kill(pid, 0) would send CTRL_C_EVENT on Windows; query the process instead.
        import ctypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # ERROR_ACCESS_DENIED: exists, not ours
        try:
            exit_code = ctypes.c_ulong()
            kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
            return exit_code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _lock_owner_alive(owner: str) -> bool:
    """Whether the process that wrote ``owner`` ("<pid>@<host>") still runs. Unknown
    owners and other hosts count as alive; the heartbeat age decides for them."""
    pid, _, host = owner.strip().partition("@")
    if not pid.isdigit() or host != socket.gethostname():
        return True
    return _pid_alive(int(pid))


def _acquire_install_lock(lock_path: Path, is_done: Callable[[], bool]) -> Callable[[], None] | None:
    """Cross-process install lock, shared with the JavaScript package: a file created
    exclusively next to the install dir, holding "<pid>@<host>" and kept fresh by a
    heartbeat. It is taken over at once when its owner process is gone (Ctrl+C,
    kill), or after _LOCK_STALE seconds without a heartbeat.
    Returns None without locking when ``is_done`` reports another process finished."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    token = f"{os.getpid()}@{socket.gethostname()}"
    denied = 0
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            pass
        except PermissionError:
            # Windows reports this while a released lock file is still being deleted;
            # a directory without write access reports it for good.
            denied += 1
            if os.name != "nt" or denied >= _LOCK_MAX_DENIED:
                raise
            time.sleep(_LOCK_POLL)
            continue
        else:
            with os.fdopen(fd, "w") as f:
                f.write(token)
            stop = threading.Event()

            def heartbeat() -> None:
                while not stop.wait(_LOCK_HEARTBEAT):
                    try:
                        os.utime(lock_path)
                    except OSError:
                        pass

            threading.Thread(target=heartbeat, name="micrybrowser-install-lock", daemon=True).start()

            def release() -> None:
                stop.set()
                # A waiter may have taken the lock over (stalled heartbeat): leave theirs.
                try:
                    if lock_path.read_text(encoding="utf-8") == token:
                        lock_path.unlink()
                except OSError:
                    pass

            return release
        denied = 0
        if is_done():
            return None
        try:
            seen = lock_path.stat().st_mtime, lock_path.read_text(encoding="utf-8")
        except FileNotFoundError:
            continue  # released meanwhile
        except OSError:
            seen = None
        if seen and (time.time() - seen[0] > _LOCK_STALE or not _lock_owner_alive(seen[1])):
            # Move the abandoned lock aside first so only one waiter takes it over. If
            # another waiter replaced it meanwhile, the moved file is their live lock: put it back.
            stale = lock_path.with_name(f"{lock_path.name}.{os.getpid()}.stale")
            try:
                os.rename(lock_path, stale)
            except OSError:
                continue
            try:
                if (stale.stat().st_mtime, stale.read_text(encoding="utf-8")) != seen:
                    os.link(stale, lock_path)
            except OSError:
                pass
            try:
                stale.unlink()
            except OSError:
                pass
            continue
        time.sleep(_LOCK_POLL)


def _prune_cache(keep_dir: Path, cache_dir: str | os.PathLike[str] | None) -> None:
    """Remove builds of this platform that no launch used for 30 days, plus leftovers
    of interrupted installs and downloads. Runs after a new build is installed."""
    now = time.time()
    for path in keep_dir.parent.iterdir():
        if path == keep_dir or path.name.endswith(".lock") or path.with_name(path.name + ".lock").exists():
            continue
        marker = _marker_path(path)
        try:
            last_used: float | None = marker.stat().st_mtime
        except OSError:
            last_used = None
        try:
            modified = last_used if last_used is not None else path.stat().st_mtime
        except OSError:
            continue
        if now - modified < (_LEFTOVER_TTL if last_used is None else _UNUSED_BUILD_TTL):
            continue
        # Drop the marker first: a partly deleted build must not look installed.
        try:
            marker.unlink()
        except OSError:
            pass
        if path.is_dir():
            shutil.rmtree(path, ignore_errors=True)
        else:
            try:
                path.unlink()
            except OSError:
                pass
    downloads = get_download_cache_dir(cache_dir)
    for file in downloads.iterdir() if downloads.is_dir() else []:
        try:
            if now - file.stat().st_mtime >= _LEFTOVER_TTL:
                file.unlink()
        except OSError:
            pass


def resolve_binary(
    browser_version: str | None = None,
    manifest_url: str | None = None,
    manifest_path: str | os.PathLike[str] | None = None,
    cache_dir: str | os.PathLike[str] | None = None,
    google_docs_offline: bool = True,
) -> tuple[str, str, dict[str, Any] | None]:
    """Return (binary_path, platform_key, manifest_entry)."""
    platform_key = get_platform_key()
    override = get_local_binary_override()
    if override:
        try:
            manifest = load_manifest(manifest_url=manifest_url, manifest_path=manifest_path)
            entry = select_entry(manifest, platform_key, browser_version)
        except Exception:  # noqa: BLE001 - override works without a manifest
            entry = None
        if google_docs_offline:
            chrome_version = str(
                (entry or {}).get("chrome_version")
                or (f"{(entry or {}).get('kernel')}.0.0.0" if entry else "158.0.0.0")
            )
            ensure_google_docs_offline(cache_dir=cache_dir, chrome_version=chrome_version)
        return override, platform_key, entry
    manifest = load_manifest(manifest_url=manifest_url, manifest_path=manifest_path)
    entry = select_entry(manifest, platform_key, browser_version)
    install_dir = get_binary_dir(platform_key, str(entry["kernel"]), str(entry["release"]), cache_dir)
    binary_path = str(get_executable_path(install_dir, platform_key))
    if _is_installed(install_dir, entry, platform_key):
        # The marker's mtime records the last use; _prune_cache keeps recently used builds.
        try:
            os.utime(_marker_path(install_dir))
        except OSError:
            pass
    else:
        release = _acquire_install_lock(
            install_dir.with_name(install_dir.name + ".lock"),
            lambda: _is_installed(install_dir, entry, platform_key),
        )
        if release is not None:
            try:
                if not _is_installed(install_dir, entry, platform_key):
                    archive = _download_archive(entry, cache_dir)
                    _install_from_archive(archive, entry, platform_key, install_dir)
                    archive.unlink()
                    _prune_cache(install_dir, cache_dir)
            finally:
                release()
    if google_docs_offline:
        chrome_version = str(entry.get("chrome_version") or f"{entry['kernel']}.0.0.0")
        ensure_google_docs_offline(cache_dir=cache_dir, chrome_version=chrome_version)
    return binary_path, platform_key, entry


def ensure_binary(
    browser_version: str | None = None,
    manifest_url: str | None = None,
    manifest_path: str | os.PathLike[str] | None = None,
    cache_dir: str | os.PathLike[str] | None = None,
    google_docs_offline: bool = True,
) -> str:
    path, _, _ = resolve_binary(
        browser_version=browser_version,
        manifest_url=manifest_url,
        manifest_path=manifest_path,
        cache_dir=cache_dir,
        google_docs_offline=google_docs_offline,
    )
    return path


def binary_info(
    browser_version: str | None = None,
    manifest_url: str | None = None,
    manifest_path: str | os.PathLike[str] | None = None,
    cache_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    platform_key = get_platform_key()
    entry: dict[str, Any] | None = None
    try:
        manifest = load_manifest(manifest_url=manifest_url, manifest_path=manifest_path)
        entry = select_entry(manifest, platform_key, browser_version)
    except Exception:  # noqa: BLE001 - report gracefully
        entry = None
    install_dir = (
        get_binary_dir(platform_key, str(entry["kernel"]), str(entry["release"]), cache_dir)
        if entry
        else None
    )
    exe = get_executable_path(install_dir, platform_key) if install_dir else None
    installed = bool(entry and install_dir and _is_installed(install_dir, entry, platform_key))
    return {
        "version": (entry.get("chrome_version") or entry.get("kernel")) if entry else None,
        "kernel": entry.get("kernel") if entry else None,
        "release": entry.get("release") if entry else None,
        "platform": platform_key,
        "binary_path": str(exe) if exe else None,
        "installed": installed,
        "cache_dir": str(install_dir) if install_dir else None,
        "download_url": entry.get("url") if entry else None,
        "manifest_source": str(get_manifest_path(manifest_path) or get_manifest_url(manifest_url) or "bundled"),
    }


def clear_cache(cache_dir: str | os.PathLike[str] | None = None) -> None:
    root = get_cache_dir(cache_dir)
    for sub in ("browsers", "downloads", "tmp", "extensions"):
        shutil.rmtree(root / sub, ignore_errors=True)
