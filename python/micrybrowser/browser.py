"""Playwright sync/async launch wrappers for micrybrowser (SunBrowser)."""

from __future__ import annotations

import asyncio
import atexit
import inspect
import shutil
import sys
import tempfile
from functools import lru_cache
from typing import Any

from ._driver_patch import acquire_sync_playwright, driver_preload, release_sync_playwright
from .config import ignore_default_args
from .download import resolve_binary
from .geoip import resolve_geoip_async, resolve_geoip_sync
from .proxy import is_socks_proxy, normalize_proxy
from .sunbrowser import create_sunbrowser_plan
from .human.config import HumanPreset, resolve_config
from .human.patch import (
    patch_browser,
    patch_browser_async,
    patch_context,
    patch_context_async,
)

_pending_cleanups: set[Any] = set()
_cleanup_exit_registered = False


def _register_cleanup(cleanup: Any) -> None:
    global _cleanup_exit_registered
    _pending_cleanups.add(cleanup)
    if not _cleanup_exit_registered:
        _cleanup_exit_registered = True
        atexit.register(_run_pending_cleanups)


def _run_pending_cleanups() -> None:
    for cleanup in list(_pending_cleanups):
        try:
            cleanup()
        except Exception:  # noqa: BLE001 - best effort at exit
            pass


_LAUNCH_KWARG_KEYS = (
    "headless",
    "proxy",
    "args",
    "stealth_args",
    "timezone",
    "locale",
    "languages",
    "user_agent",
    "geoip",
    "humanize",
    "human_preset",
    "human_config",
    "extension_paths",
    "google_docs_offline",
    "browser_version",
    "manifest_url",
    "manifest_path",
    "cache_dir",
    "fingerprint",
    "screen",
    "platform",
    "hardware_concurrency",
    "device_memory",
    "webrtc",
    "geolocation",
    "client_hints",
    "cdp_mask",
    "start_time",
)


def _normalize_launch_kwargs(kwargs: dict[str, Any]) -> dict[str, Any]:
    known = {k: kwargs.pop(k) for k in list(kwargs) if k in _LAUNCH_KWARG_KEYS}
    defaults: dict[str, Any] = {
        "headless": True,
        "proxy": None,
        "args": None,
        "stealth_args": True,
        "timezone": None,
        "locale": None,
        "languages": None,
        "user_agent": None,
        "geoip": False,
        "humanize": False,
        "human_preset": "default",
        "human_config": None,
        "extension_paths": None,
        "google_docs_offline": True,
        "browser_version": None,
        "manifest_url": None,
        "manifest_path": None,
        "cache_dir": None,
        "fingerprint": None,
        "screen": None,
        "platform": None,
        "hardware_concurrency": None,
        "device_memory": None,
        "webrtc": None,
        "geolocation": None,
        "client_hints": None,
        "cdp_mask": True,
        "start_time": None,
    }
    defaults.update(known)
    return defaults


@lru_cache(maxsize=None)
def _playwright_launch_params() -> frozenset[str]:
    from playwright.sync_api import BrowserType

    return frozenset(inspect.signature(BrowserType.launch).parameters) - {"self"}


def _pop_launch_kwargs(kwargs: dict[str, Any]) -> dict[str, Any]:
    """Remove and return the Playwright ``launch()`` options (env, slow_mo, ...) in kwargs."""
    params = _playwright_launch_params()
    return {k: kwargs.pop(k) for k in list(kwargs) if k in params}


def _plan_to_playwright_options(
    plan: dict[str, Any],
    binary_path: str,
    platform_key: str,
    options: dict[str, Any],
    extra_launch_kwargs: dict[str, Any],
) -> dict[str, Any]:
    normalized = normalize_proxy(options["proxy"])
    extra = dict(extra_launch_kwargs)
    # Merged rather than replaced: dropping ours would bring back --enable-automation
    # or lose the cdp_mask/TZ variables.
    user_ignore = extra.pop("ignore_default_args", None)
    user_env = extra.pop("env", None)
    launch_options: dict[str, Any] = {
        "executable_path": binary_path,
        "headless": options["headless"],
        "args": plan["args"],
        "ignore_default_args": True
        if user_ignore is True
        else [*ignore_default_args(platform_key), *(user_ignore or [])],
        # Playwright disables the Chromium sandbox by default. Keep it on where it works
        # out of the box; Linux leaves it off (root, containers, and AppArmor-restricted
        # user namespaces make it fail). Override with chromium_sandbox=...
        "chromium_sandbox": sys.platform != "linux",
        "env": {**plan["env"], **(user_env or {})},
    }
    # SOCKS proxies are passed to SunBrowser by the plan (see create_sunbrowser_plan).
    if normalized and not is_socks_proxy(normalized):
        launch_options["proxy"] = normalized
    launch_options.update(extra)
    return launch_options


def _prepare(
    options: dict[str, Any],
    geo: dict[str, Any] | None,
    extra_launch_kwargs: dict[str, Any],
    user_data_dir: str | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Return (SunBrowser plan, Playwright launch kwargs). Blocking: may download SunBrowser."""
    geo = geo or {}
    binary_path, platform_key, entry = resolve_binary(
        browser_version=options["browser_version"],
        manifest_url=options["manifest_url"],
        manifest_path=options["manifest_path"],
        cache_dir=options["cache_dir"],
        google_docs_offline=options["google_docs_offline"],
    )
    chrome_version = (
        (entry or {}).get("chrome_version")
        or (f"{(entry or {}).get('kernel')}.0.0.0" if entry else "158.0.0.0")
    )
    plan = create_sunbrowser_plan(
        platform_key=platform_key,
        chrome_version=chrome_version,
        headless=options["headless"],
        args=options["args"],
        proxy=options["proxy"],
        stealth_args=options["stealth_args"],
        timezone=options["timezone"] or geo.get("timezone"),
        locale=options["locale"] or geo.get("locale"),
        languages=options["languages"],
        user_agent=options["user_agent"],
        fingerprint=options["fingerprint"],
        screen=options["screen"],
        platform=options["platform"],
        hardware_concurrency=options["hardware_concurrency"],
        device_memory=options["device_memory"],
        webrtc=options["webrtc"],
        geolocation=options["geolocation"],
        client_hints=options["client_hints"],
        extension_paths=options["extension_paths"],
        google_docs_offline=options["google_docs_offline"],
        cdp_mask=options["cdp_mask"],
        start_time=options["start_time"],
        user_data_dir=user_data_dir,
        cache_dir=options["cache_dir"],
    )
    # Removed at exit if the browser is never closed.
    remove_config = plan["cleanup"]

    def cleanup() -> None:
        _pending_cleanups.discard(cleanup)
        remove_config()

    plan["cleanup"] = cleanup
    plan["chrome_version"] = chrome_version
    _register_cleanup(cleanup)
    return plan, _plan_to_playwright_options(plan, binary_path, platform_key, options, extra_launch_kwargs)


def _normalize_new_context_kwargs(kwargs: dict[str, Any]) -> dict[str, Any]:
    opts = dict(kwargs)
    if opts.get("viewport") is None and opts.get("no_viewport") is None:
        opts["no_viewport"] = True
    if opts.get("viewport") is None:
        opts.pop("viewport", None)
    return opts


def _is_default_context_kwargs(opts: dict[str, Any]) -> bool:
    return all(key == "no_viewport" and value is True for key, value in opts.items())


class _PersistentBrowserSync:
    """Browser facade over temporary persistent contexts (extensions need them)."""

    def __init__(
        self,
        playwright: Any,
        shared: dict[str, Any],
        plan: dict[str, Any],
        launch_options: dict[str, Any],
        default_context: Any,
        default_dir: str,
    ) -> None:
        self._playwright = playwright
        self._shared = shared
        self._plan = plan
        self._launch_options = launch_options
        self._version = str(plan.get("chrome_version") or "")
        self._contexts: list[Any] = []
        self._default_context = default_context
        self._default_used = False
        self._profile_dirs: set[str] = set()
        self._closed = False
        self._profile_cleanup = self._cleanup_profiles
        _register_cleanup(self._profile_cleanup)
        self._track_context(default_context, default_dir)

    @property
    def version(self) -> str:
        return self._version

    @property
    def contexts(self) -> list[Any]:
        return list(self._contexts)

    def is_connected(self) -> bool:
        return not self._closed

    def _cleanup_profiles(self) -> None:
        for directory in list(self._profile_dirs):
            shutil.rmtree(directory, ignore_errors=True)
        self._profile_dirs.clear()

    def _active_browser(self) -> Any:
        if self._contexts:
            try:
                browser = self._contexts[0].browser
                if browser is not None:
                    return browser
            except Exception:  # noqa: BLE001
                pass
        if self._default_context is not None:
            try:
                return self._default_context.browser
            except Exception:  # noqa: BLE001
                pass
        return None

    def __getattr__(self, name: str) -> Any:
        active = self._active_browser()
        if active is None:
            raise AttributeError(name)
        return getattr(active, name)

    def _track_context(self, context: Any, directory: str) -> None:
        self._profile_dirs.add(directory)
        orig_close = context.close

        def close(*args: Any, **kwargs: Any) -> Any:
            try:
                return orig_close(*args, **kwargs)
            finally:
                shutil.rmtree(directory, ignore_errors=True)
                self._profile_dirs.discard(directory)
                if context in self._contexts:
                    self._contexts.remove(context)
                if self._default_context is context:
                    self._default_context = None

        context.close = close

    def _launch_context(self, options: dict[str, Any]) -> Any:
        directory = tempfile.mkdtemp(prefix="micrybrowser-profile-")
        try:
            context = self._playwright.chromium.launch_persistent_context(
                directory, **{**self._launch_options, **options}
            )
        except BaseException:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        self._track_context(context, directory)
        return context

    def new_context(self, **kwargs: Any) -> Any:
        if self._closed:
            raise RuntimeError("Browser is closed")
        options = _normalize_new_context_kwargs(kwargs)
        if not self._default_used:
            self._default_used = True
            if _is_default_context_kwargs(options) and self._default_context is not None:
                self._contexts.append(self._default_context)
                return self._default_context
            if self._default_context is not None:
                unused = self._default_context
                self._default_context = None
                try:
                    unused.close()
                except Exception:  # noqa: BLE001
                    pass
        context = self._launch_context(options)
        self._contexts.append(context)
        return context

    def new_page(self, **kwargs: Any) -> Any:
        context = self.new_context(**kwargs)
        return context.new_page()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        contexts = list(self._contexts)
        if self._default_context is not None and self._default_context not in contexts:
            contexts.append(self._default_context)
        self._contexts.clear()
        self._default_context = None
        for context in contexts:
            try:
                context.close()
            except Exception:  # noqa: BLE001
                pass
        self._cleanup_profiles()
        _pending_cleanups.discard(self._profile_cleanup)
        self._plan["cleanup"]()
        release_sync_playwright(self._shared)


class _PersistentBrowserAsync:
    """Async browser facade over temporary persistent contexts."""

    def __init__(
        self,
        playwright: Any,
        plan: dict[str, Any],
        launch_options: dict[str, Any],
        default_context: Any,
        default_dir: str,
    ) -> None:
        self._playwright = playwright
        self._plan = plan
        self._launch_options = launch_options
        self._version = str(plan.get("chrome_version") or "")
        self._contexts: list[Any] = []
        self._default_context = default_context
        self._default_used = False
        self._profile_dirs: set[str] = set()
        self._closed = False
        self._profile_cleanup = self._cleanup_profiles
        _register_cleanup(self._profile_cleanup)
        self._track_context(default_context, default_dir)

    @property
    def version(self) -> str:
        return self._version

    @property
    def contexts(self) -> list[Any]:
        return list(self._contexts)

    def is_connected(self) -> bool:
        return not self._closed

    def _cleanup_profiles(self) -> None:
        for directory in list(self._profile_dirs):
            shutil.rmtree(directory, ignore_errors=True)
        self._profile_dirs.clear()

    def _active_browser(self) -> Any:
        if self._contexts:
            try:
                browser = self._contexts[0].browser
                if browser is not None:
                    return browser
            except Exception:  # noqa: BLE001
                pass
        if self._default_context is not None:
            try:
                return self._default_context.browser
            except Exception:  # noqa: BLE001
                pass
        return None

    def __getattr__(self, name: str) -> Any:
        active = self._active_browser()
        if active is None:
            raise AttributeError(name)
        return getattr(active, name)

    def _track_context(self, context: Any, directory: str) -> None:
        self._profile_dirs.add(directory)
        orig_close = context.close

        async def close(*args: Any, **kwargs: Any) -> Any:
            try:
                return await orig_close(*args, **kwargs)
            finally:
                shutil.rmtree(directory, ignore_errors=True)
                self._profile_dirs.discard(directory)
                if context in self._contexts:
                    self._contexts.remove(context)
                if self._default_context is context:
                    self._default_context = None

        context.close = close

    async def _launch_context(self, options: dict[str, Any]) -> Any:
        directory = tempfile.mkdtemp(prefix="micrybrowser-profile-")
        try:
            context = await self._playwright.chromium.launch_persistent_context(
                directory, **{**self._launch_options, **options}
            )
        except BaseException:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        self._track_context(context, directory)
        return context

    async def new_context(self, **kwargs: Any) -> Any:
        if self._closed:
            raise RuntimeError("Browser is closed")
        options = _normalize_new_context_kwargs(kwargs)
        if not self._default_used:
            self._default_used = True
            if _is_default_context_kwargs(options) and self._default_context is not None:
                self._contexts.append(self._default_context)
                return self._default_context
            if self._default_context is not None:
                unused = self._default_context
                self._default_context = None
                try:
                    await unused.close()
                except Exception:  # noqa: BLE001
                    pass
        context = await self._launch_context(options)
        self._contexts.append(context)
        return context

    async def new_page(self, **kwargs: Any) -> Any:
        context = await self.new_context(**kwargs)
        return await context.new_page()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        contexts = list(self._contexts)
        if self._default_context is not None and self._default_context not in contexts:
            contexts.append(self._default_context)
        self._contexts.clear()
        self._default_context = None
        for context in contexts:
            try:
                await context.close()
            except Exception:  # noqa: BLE001
                pass
        self._cleanup_profiles()
        _pending_cleanups.discard(self._profile_cleanup)
        self._plan["cleanup"]()
        await self._playwright.stop()


def build_launch_options(**kwargs: Any) -> dict[str, Any]:
    """Build the kwargs dict for ``playwright.chromium.launch(**opts)``."""
    extra = {k: v for k, v in kwargs.items() if k not in _LAUNCH_KWARG_KEYS}
    options = _normalize_launch_kwargs(dict(kwargs))

    geo = resolve_geoip_sync(options["proxy"]) if options["geoip"] else None
    _plan, launch_options = _prepare(options, geo, extra)
    return launch_options


def build_context_kwargs(
    color_scheme: str | None = None,
    context_options: dict[str, Any] | None = None,
    **kwargs: Any,
) -> dict[str, Any]:
    result: dict[str, Any] = {}
    if context_options:
        result.update(context_options)
    result.pop("locale", None)
    result.pop("timezone_id", None)
    result.pop("timezoneId", None)
    if color_scheme:
        result["color_scheme"] = color_scheme
    result.pop("viewport", None)
    result["no_viewport"] = True
    result.update(kwargs)
    result.pop("viewport", None)
    result["no_viewport"] = True
    return result


def _close_then(target: Any, plan: dict[str, Any], shared: dict[str, Any]) -> None:
    """Make ``target.close`` remove the plan and release the shared driver.

    Only the first call closes: once the last user released the driver, a
    second Playwright close would fail on the stopped driver.
    """
    orig_close = target.close
    closed = False

    def close(*args: Any, **close_kwargs: Any) -> Any:
        nonlocal closed
        if closed:
            return None
        closed = True
        try:
            return orig_close(*args, **close_kwargs)
        finally:
            plan["cleanup"]()
            release_sync_playwright(shared)

    target.close = close


def _patch_new_context(browser: Any) -> None:
    """Default contexts to no viewport.

    Patched on the implementation object shared by the sync and async APIs:
    ``Browser.new_page`` creates its context through it too.
    """
    impl = browser._impl_obj
    orig_new_context = impl.new_context

    async def new_context(**kwargs: Any) -> Any:
        # Playwright treats viewport=None as "not set".
        if kwargs.get("viewport") is None and kwargs.get("no_viewport") is None:
            kwargs["no_viewport"] = True
        return await orig_new_context(**kwargs)

    impl.new_context = new_context


def humanize_browser(
    browser: Any,
    human_preset: HumanPreset = "default",
    human_config: dict[str, Any] | None = None,
) -> None:
    patch_browser(browser, resolve_config(human_preset, human_config))


def humanize_browser_async(
    browser: Any,
    human_preset: HumanPreset = "default",
    human_config: dict[str, Any] | None = None,
) -> None:
    patch_browser_async(browser, resolve_config(human_preset, human_config))


def launch(**kwargs: Any) -> Any:
    extra = {k: v for k, v in kwargs.items() if k not in _LAUNCH_KWARG_KEYS}
    options = _normalize_launch_kwargs(dict(kwargs))
    shared = acquire_sync_playwright()
    plan: dict[str, Any] | None = None
    try:
        geo = resolve_geoip_sync(options["proxy"]) if options["geoip"] else None
        plan, launch_options = _prepare(options, geo, extra)
        if plan["fingerprint"]["extensions"]:
            profile_dir = tempfile.mkdtemp(prefix="micrybrowser-profile-")
            try:
                default_context = shared["playwright"].chromium.launch_persistent_context(
                    profile_dir, **{**launch_options, "no_viewport": True}
                )
            except BaseException:
                shutil.rmtree(profile_dir, ignore_errors=True)
                raise
            try:
                browser = _PersistentBrowserSync(
                    shared["playwright"], shared, plan, launch_options, default_context, profile_dir
                )
            except BaseException:
                try:
                    default_context.close()
                except Exception:  # noqa: BLE001
                    pass
                shutil.rmtree(profile_dir, ignore_errors=True)
                raise
        else:
            browser = shared["playwright"].chromium.launch(**launch_options)
            _close_then(browser, plan, shared)
            _patch_new_context(browser)
    except BaseException:
        if plan is not None:
            plan["cleanup"]()
        release_sync_playwright(shared)
        raise

    if options["humanize"]:
        patch_browser(browser, resolve_config(options["human_preset"], options["human_config"]))
    return browser


async def launch_async(**kwargs: Any) -> Any:
    from playwright.async_api import async_playwright

    extra = {k: v for k, v in kwargs.items() if k not in _LAUNCH_KWARG_KEYS}
    options = _normalize_launch_kwargs(dict(kwargs))
    geo = await resolve_geoip_async(options["proxy"]) if options["geoip"] else None
    plan, launch_options = await asyncio.to_thread(_prepare, options, geo, extra)

    pw = None
    try:
        with driver_preload():
            pw = await async_playwright().start()
        if plan["fingerprint"]["extensions"]:
            profile_dir = tempfile.mkdtemp(prefix="micrybrowser-profile-")
            try:
                default_context = await pw.chromium.launch_persistent_context(
                    profile_dir, **{**launch_options, "no_viewport": True}
                )
            except BaseException:
                shutil.rmtree(profile_dir, ignore_errors=True)
                raise
            try:
                browser = _PersistentBrowserAsync(pw, plan, launch_options, default_context, profile_dir)
            except BaseException:
                try:
                    await default_context.close()
                except Exception:  # noqa: BLE001
                    pass
                shutil.rmtree(profile_dir, ignore_errors=True)
                raise
        else:
            browser = await pw.chromium.launch(**launch_options)
            orig_close = browser.close

            async def _close(*args: Any, **close_kwargs: Any) -> Any:
                try:
                    return await orig_close(*args, **close_kwargs)
                finally:
                    plan["cleanup"]()
                    await pw.stop()

            browser.close = _close
            _patch_new_context(browser)
    except BaseException:
        plan["cleanup"]()
        if pw is not None:
            await pw.stop()
        raise

    if options["humanize"]:
        patch_browser_async(browser, resolve_config(options["human_preset"], options["human_config"]))
    return browser


def _split_context_kwargs(kwargs: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """(micrybrowser launch kwargs, Playwright launch() kwargs, new_context() kwargs)."""
    rest = {k: v for k, v in kwargs.items() if k not in _LAUNCH_KWARG_KEYS}
    launch_extra = _pop_launch_kwargs(rest)
    own = {k: v for k, v in kwargs.items() if k in _LAUNCH_KWARG_KEYS}
    return own, launch_extra, rest


def launch_context(
    color_scheme: str | None = None,
    context_options: dict[str, Any] | None = None,
    **kwargs: Any,
) -> Any:
    launch_kwargs, launch_extra, context_extra = _split_context_kwargs(kwargs)
    humanize = bool(launch_kwargs.get("humanize", False))
    human_preset = launch_kwargs.get("human_preset", "default")
    human_config = launch_kwargs.get("human_config")
    launch_kwargs["humanize"] = False
    browser = launch(**launch_kwargs, **launch_extra)
    try:
        context = browser.new_context(
            **build_context_kwargs(color_scheme=color_scheme, context_options=context_options, **context_extra)
        )
    except BaseException:
        browser.close()
        raise
    orig_close = context.close

    def _close(*args: Any, **close_kwargs: Any) -> Any:
        try:
            return orig_close(*args, **close_kwargs)
        finally:
            browser.close()

    context.close = _close
    if humanize:
        patch_context(context, resolve_config(human_preset, human_config))
    return context


async def launch_context_async(
    color_scheme: str | None = None,
    context_options: dict[str, Any] | None = None,
    **kwargs: Any,
) -> Any:
    launch_kwargs, launch_extra, context_extra = _split_context_kwargs(kwargs)
    humanize = bool(launch_kwargs.get("humanize", False))
    human_preset = launch_kwargs.get("human_preset", "default")
    human_config = launch_kwargs.get("human_config")
    launch_kwargs["humanize"] = False
    browser = await launch_async(**launch_kwargs, **launch_extra)
    try:
        context = await browser.new_context(
            **build_context_kwargs(color_scheme=color_scheme, context_options=context_options, **context_extra)
        )
    except BaseException:
        await browser.close()
        raise
    orig_close = context.close

    async def _close(*args: Any, **close_kwargs: Any) -> Any:
        try:
            return await orig_close(*args, **close_kwargs)
        finally:
            await browser.close()

    context.close = _close
    if humanize:
        patch_context_async(context, resolve_config(human_preset, human_config))
    return context


def _persistent_kwargs(kwargs: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """(normalized options, Playwright launch() kwargs, context kwargs) for a persistent context."""
    extra = {k: v for k, v in kwargs.items() if k not in _LAUNCH_KWARG_KEYS}
    options = _normalize_launch_kwargs(dict(kwargs))
    launch_extra = _pop_launch_kwargs(extra)
    extra.pop("viewport", None)
    context_extra = {
        **build_context_kwargs(
            color_scheme=extra.pop("color_scheme", None),
            context_options=extra.pop("context_options", None),
        ),
        **extra,
        "no_viewport": True,
    }
    return options, launch_extra, context_extra


def launch_persistent_context(user_data_dir: str, **kwargs: Any) -> Any:
    options, launch_extra, context_extra = _persistent_kwargs(kwargs)
    shared = acquire_sync_playwright()
    plan: dict[str, Any] | None = None
    try:
        geo = resolve_geoip_sync(options["proxy"]) if options["geoip"] else None
        plan, launch_options = _prepare(options, geo, launch_extra, user_data_dir)
        context = shared["playwright"].chromium.launch_persistent_context(
            user_data_dir, **{**launch_options, **context_extra}
        )
    except BaseException:
        if plan is not None:
            plan["cleanup"]()
        release_sync_playwright(shared)
        raise

    _close_then(context, plan, shared)
    if options["humanize"]:
        patch_context(context, resolve_config(options["human_preset"], options["human_config"]))
    return context


async def launch_persistent_context_async(user_data_dir: str, **kwargs: Any) -> Any:
    from playwright.async_api import async_playwright

    options, launch_extra, context_extra = _persistent_kwargs(kwargs)
    geo = await resolve_geoip_async(options["proxy"]) if options["geoip"] else None
    plan, launch_options = await asyncio.to_thread(_prepare, options, geo, launch_extra, user_data_dir)
    pw = None
    try:
        with driver_preload():
            pw = await async_playwright().start()
        context = await pw.chromium.launch_persistent_context(
            user_data_dir, **{**launch_options, **context_extra}
        )
    except BaseException:
        plan["cleanup"]()
        if pw is not None:
            await pw.stop()
        raise
    orig_close = context.close

    async def _close(*args: Any, **close_kwargs: Any) -> Any:
        try:
            return await orig_close(*args, **close_kwargs)
        finally:
            plan["cleanup"]()
            await pw.stop()

    context.close = _close
    if options["humanize"]:
        patch_context_async(context, resolve_config(options["human_preset"], options["human_config"]))
    return context
