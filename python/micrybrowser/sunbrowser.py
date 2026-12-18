"""SunBrowser launch arguments, fingerprint configuration and profile persistence."""

from __future__ import annotations

import base64
import json
import os
import random
import secrets
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any

from ._manifest import MANIFEST as BUNDLED_MANIFEST
from ._webgl_presets import WEBGL_PRESETS
from .config import SUNBROWSER_DISABLED_FEATURES, playwright_enabled_features
from .default_extension import prepare_google_docs_offline
from .download import build_chrome_version
from .proxy import ProxyRelay, needs_relay, normalize_proxy

_CUSTOM_ALPHABET = "hTy1bfRJz4nLPcBCO7WtmNIaGvVeul5Zo8kq32UxrYw_-0gsjp96SDFXQiEMKdHA"
_STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
_PROFILE_FILE = ".micrybrowser-profile.json"


def custom_base64_encode(value: str | bytes) -> str:
    raw = value.encode("utf-8") if isinstance(value, str) else value
    standard = base64.b64encode(raw).decode("ascii")
    return "".join(
        _CUSTOM_ALPHABET[_STANDARD_ALPHABET.index(ch)]
        if ch in _STANDARD_ALPHABET
        else ch
        for ch in standard
    )


def custom_base64_decode(value: str) -> str:
    standard = "".join(
        _STANDARD_ALPHABET[_CUSTOM_ALPHABET.index(ch)]
        if ch in _CUSTOM_ALPHABET
        else ch
        for ch in value
    )
    return base64.b64decode(standard).decode("utf-8")


def random_user_id() -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(16)).decode("ascii").rstrip("=")


def _hash_string(value: str) -> int:
    h = 0
    for ch in value:
        h = (31 * h + ord(ch)) & 0xFFFFFFFF
        if h >= 0x80000000:
            h -= 0x100000000
    return abs(h)


def _normalize_screen(screen: Any) -> tuple[int, int] | None:
    if not screen:
        return None
    if isinstance(screen, dict):
        return int(round(screen["width"])), int(round(screen["height"]))
    return int(round(screen[0])), int(round(screen[1]))


def _platform_defaults(platform_key: str) -> dict[str, Any]:
    if platform_key == "windows-x64":
        return {
            "navigator_platform": "Win32",
            "ch_platform": "Windows",
            "ch_platform_version": "10.0.0",
            "ch_architecture": "x86",
            "ch_bitness": "64",
            "ua_os": "Windows NT 10.0; Win64; x64",
            "screens": [(1920, 1080), (1920, 1200), (1600, 900), (1536, 864), (1366, 768), (2560, 1440)],
        }
    return {
        "navigator_platform": "Linux x86_64",
        "ch_platform": "Linux",
        "ch_platform_version": "",
        "ch_architecture": "x86",
        "ch_bitness": "64",
        "ua_os": "X11; Linux x86_64",
        "screens": [(1920, 1080), (1600, 900), (1366, 768), (2560, 1440)],
    }


def _webgl_family(platform_key: str) -> str:
    return "windows" if platform_key.startswith("windows") else "linux"


def webgl_preset_for(platform_key: str, user_id: str) -> dict[str, Any]:
    """The GPU SunBrowser reports for a profile: a common real GPU of the platform, chosen by user_id."""
    gpus = WEBGL_PRESETS[_webgl_family(platform_key)]["gpus"]
    return dict(gpus[_hash_string(user_id) % len(gpus)])


def build_webgl_config(platform_key: str, gpu: dict[str, Any]) -> dict[str, Any]:
    """SunBrowser's WebGLFP file: the reported vendor/renderer, WebGPU adapter info, and
    WebGL parameter overrides by GL constant name. The parameters lift software
    renderers (SwiftShader: 8192) to the limits of the reported GPU class."""
    return {
        "UNMASKED_VENDOR_WEBGL": gpu["vendor"],
        "UNMASKED_RENDERER_WEBGL": gpu["renderer"],
        "SUPPORTED_EXTENSIONS": [],
        **WEBGL_PRESETS[_webgl_family(platform_key)]["params"],
        **({"GPUAdapterInfo": gpu["adapter"]} if gpu.get("adapter") else {}),
    }


def build_user_agent(platform_key: str, chrome_version: str) -> str:
    defaults = _platform_defaults(platform_key)
    major = chrome_version.split(".")[0] or chrome_version
    return (
        f"Mozilla/5.0 ({defaults['ua_os']}) AppleWebKit/537.36 "
        f"(KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36"
    )


def build_accept_language(languages: list[str]) -> str:
    parts: list[str] = []
    for index, language in enumerate(languages):
        if index == 0:
            parts.append(language)
        else:
            q = max(0.1, 1 - index * 0.1)
            parts.append(f"{language};q={q:.1f}")
    return ",".join(parts)


def resolve_languages(locale: str | None = None, languages: list[str] | None = None) -> list[str]:
    if languages:
        return list(languages)
    if locale:
        primary = locale.split("-")[0]
        return [locale, primary] if primary and primary != locale else [locale]
    return ["en-US", "en"]


def _profile_path(user_data_dir: str | os.PathLike[str]) -> Path:
    return Path(user_data_dir) / _PROFILE_FILE


# The profile file is shared with the JavaScript package: it is written with the
# JavaScript (camelCase) keys; files written by older Python releases use these
# snake_case names and are read as well.
_STORED_KEYS = {
    "user_id": "userId",
    "hardware_concurrency": "hardwareConcurrency",
    "device_memory": "deviceMemory",
    "canvas_mark": "canvasMark",
    "webgl_mark": "webglMark",
    "audio_fp": "audioFp",
    "client_rect_fp": "clientRectFp",
}
_STORED_KEYS_PY = {camel: snake for snake, camel in _STORED_KEYS.items()}


def _read_stored(user_data_dir: str | os.PathLike[str] | None) -> dict[str, Any]:
    if not user_data_dir:
        return {}
    try:
        data = json.loads(_profile_path(user_data_dir).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {_STORED_KEYS_PY.get(key, key): value for key, value in data.items()}


def _write_stored(user_data_dir: str | os.PathLike[str], fingerprint: dict[str, Any]) -> None:
    try:
        path = _profile_path(user_data_dir)
        path.parent.mkdir(parents=True, exist_ok=True)
        stored = {_STORED_KEYS.get(key, key): value for key, value in fingerprint.items()}
        path.write_text(json.dumps(stored, indent=2) + "\n", encoding="utf-8")
    except OSError:
        pass


def resolve_fingerprint(
    fingerprint: dict[str, Any] | None = None,
    platform_key: str | None = None,
    chrome_version: str | None = None,
    user_data_dir: str | os.PathLike[str] | None = None,
    *,
    screen: Any = None,
    platform: str | None = None,
    hardware_concurrency: int | None = None,
    device_memory: int | None = None,
    webrtc: Any = None,
    geolocation: Any = None,
    client_hints: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if platform_key is None:
        from .config import get_platform_key

        platform_key = get_platform_key()
    defaults = _platform_defaults(platform_key)
    if chrome_version is None:
        chrome_version = build_chrome_version(BUNDLED_MANIFEST["platforms"][platform_key])
    stored = _read_stored(user_data_dir)
    explicit = fingerprint or {}
    fp: dict[str, Any] = {**stored, **explicit}
    if screen is not None:
        fp["screen"] = screen
    if platform is not None:
        fp["platform"] = platform
    if hardware_concurrency is not None:
        fp["hardware_concurrency"] = hardware_concurrency
    if device_memory is not None:
        fp["device_memory"] = device_memory
    if webrtc is not None:
        fp["webrtc"] = webrtc
    if geolocation is not None:
        fp["geolocation"] = geolocation
    if client_hints is not None:
        fp["client_hints"] = {**(fp.get("client_hints") or {}), **client_hints}

    user_id = fp.get("user_id") or random_user_id()
    screen_value = _normalize_screen(fp.get("screen")) or random.choice(defaults["screens"])
    platform_string = fp.get("platform") or defaults["navigator_platform"]
    hw = int(fp.get("hardware_concurrency") or random.choice([4, 8, 12, 16]))
    mem = int(fp.get("device_memory") or random.choice([4, 8]))
    explicit_canvas_mark = explicit.get("canvas_mark")
    explicit_webgl_mark = explicit.get("webgl_mark")
    explicit_audio_fp = explicit.get("audio_fp")
    explicit_client_rect_fp = explicit.get("client_rect_fp")
    explicit_user_id = explicit.get("user_id")
    # Default: fresh random values per launch/profile. A custom profile (explicit
    # fields or user_id) stays consistent, and persistent profiles keep their
    # stored identity across launches.
    if explicit_canvas_mark is not None:
        canvas_mark = str(explicit_canvas_mark)
    elif explicit_user_id:
        canvas_mark = str(explicit_user_id)
    elif stored.get("canvas_mark") is not None:
        canvas_mark = str(stored["canvas_mark"])
    else:
        canvas_mark = random_user_id()

    if explicit_webgl_mark is not None:
        webgl_mark = str(explicit_webgl_mark)
    elif explicit_user_id:
        webgl_mark = str(explicit_user_id)
    elif stored.get("webgl_mark") is not None:
        webgl_mark = str(stored["webgl_mark"])
    else:
        webgl_mark = user_id

    webgl_choice = explicit.get("webgl") if explicit_user_id else fp.get("webgl")
    webgl = None if webgl_choice == "native" else (webgl_choice or webgl_preset_for(platform_key, user_id))

    if explicit_audio_fp is not None:
        audio_fp = int(explicit_audio_fp)
    elif explicit_user_id:
        audio_fp = (_hash_string(user_id) % 1_000_000) + 1
    elif stored.get("audio_fp") is not None:
        audio_fp = int(stored["audio_fp"])
    else:
        audio_fp = random.randint(1, 1_000_000)

    if explicit_client_rect_fp is not None:
        client_rect_fp = int(explicit_client_rect_fp)
    elif explicit_user_id:
        client_rect_fp = (_hash_string(user_id) % 20000) + 1
    elif stored.get("client_rect_fp") is not None:
        client_rect_fp = int(stored["client_rect_fp"])
    else:
        client_rect_fp = (_hash_string(user_id) % 20000) + 1
    derived_hints = {
        "platform": defaults["ch_platform"],
        "platformVersion": defaults["ch_platform_version"],
        "architecture": defaults["ch_architecture"],
        "model": "",
        "mobile": False,
        "wow64": False,
        "uaFullVersion": chrome_version,
        "bitness": defaults["ch_bitness"],
        **(fp.get("client_hints") or {}),
    }
    resolved = {
        "user_id": user_id,
        "screen": screen_value,
        "platform": platform_string,
        "hardware_concurrency": hw,
        "device_memory": mem,
        "canvas_mark": canvas_mark,
        "webgl_mark": webgl_mark,
        "audio_fp": audio_fp,
        "client_rect_fp": client_rect_fp,
        "client_hints": derived_hints,
        "static_config": dict(fp.get("static_config") or {}),
        "extended_params": dict(fp.get("extended_params") or {}),
        "webrtc": fp.get("webrtc"),
        "geolocation": fp.get("geolocation"),
        "webgl_fp": fp.get("webgl_fp"),
        "webgl": webgl,
        "cookies_file": fp.get("cookies_file"),
        "custom_icon": fp.get("custom_icon"),
        "automation_controlled": fp.get("automation_controlled"),
        "disable_js_debugger": fp.get("disable_js_debugger"),
        "disable_save_password": fp.get("disable_save_password"),
        "do_not_track": fp.get("do_not_track"),
    }
    if user_data_dir:
        _write_stored(
            user_data_dir,
            {
                "user_id": user_id,
                "screen": list(screen_value),
                "platform": platform_string,
                "hardware_concurrency": hw,
                "device_memory": mem,
                "canvas_mark": canvas_mark,
                "webgl_mark": webgl_mark,
                "webgl": webgl or "native",
                "audio_fp": audio_fp,
                "client_rect_fp": client_rect_fp,
            },
        )
    return resolved


# Chromium honours only the last occurrence of a switch, so caller-supplied
# feature lists are combined with ours instead of replacing them. A feature the
# caller enables is removed from our disable list, and vice versa.
_OPPOSITE_FEATURE_SWITCH = {
    "--enable-features": "--disable-features",
    "--disable-features": "--enable-features",
    "--enable-blink-features": "--disable-blink-features",
    "--disable-blink-features": "--enable-blink-features",
}


def _feature_list(arg: str | None) -> list[str]:
    if not arg:
        return []
    return [f for f in arg.split("=", 1)[-1].split(",") if f]


def _feature_name(feature: str) -> str:
    # "Feature:param/value" and "Feature<Trial" name the same feature as "Feature".
    return feature.replace("<", ":").split(":", 1)[0]


def merge_args(base: list[str], overrides: list[str]) -> list[str]:
    merged: dict[str, str] = {}
    for arg in base:
        if arg.startswith("--"):
            merged[arg.split("=", 1)[0]] = arg
    for arg in overrides:
        if not arg.startswith("--"):
            merged[f"\0{arg}"] = arg
            continue
        name = arg.split("=", 1)[0]
        opposite = _OPPOSITE_FEATURE_SWITCH.get(name)
        if opposite is None:
            merged[name] = arg
            continue
        added = _feature_list(arg)
        added_names = {_feature_name(f) for f in added}
        own = [f for f in _feature_list(merged.get(name)) if _feature_name(f) not in added_names]
        merged[name] = f"{name}={','.join(own + added)}"
        kept = [f for f in _feature_list(merged.get(opposite)) if _feature_name(f) not in added_names]
        if kept:
            merged[opposite] = f"{opposite}={','.join(kept)}"
        else:
            merged.pop(opposite, None)
    return list(merged.values())


def _linux_has_audio() -> bool:
    """Chromium on Linux lists media devices through PulseAudio/PipeWire or ALSA."""
    if os.environ.get("PULSE_SERVER"):
        return True
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR")
    if runtime_dir and any(Path(runtime_dir, name).exists() for name in ("pulse/native", "pipewire-0")):
        return True
    try:
        return any(name.startswith("pcm") for name in os.listdir("/dev/snd"))
    except OSError:
        return False


def create_sunbrowser_plan(
    *,
    platform_key: str,
    chrome_version: str,
    headless: bool = True,
    args: list[str] | None = None,
    proxy: Any = None,
    stealth_args: bool = True,
    timezone: str | None = None,
    locale: str | None = None,
    languages: list[str] | None = None,
    user_agent: str | None = None,
    fingerprint: dict[str, Any] | None = None,
    screen: Any = None,
    platform: str | None = None,
    hardware_concurrency: int | None = None,
    device_memory: int | None = None,
    webrtc: Any = None,
    geolocation: Any = None,
    client_hints: dict[str, Any] | None = None,
    extension_paths: list[str] | None = None,
    google_docs_offline: bool = True,
    cdp_mask: bool = True,
    start_time: int | None = None,
    user_data_dir: str | os.PathLike[str] | None = None,
    cache_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    langs = resolve_languages(locale, languages)
    locale_value = locale or langs[0] or "en-US"
    now = int(start_time if start_time is not None else time.time())
    fingerprint_options = {
        "fingerprint": fingerprint,
        "screen": screen,
        "platform": platform,
        "hardware_concurrency": hardware_concurrency,
        "device_memory": device_memory,
        "webrtc": webrtc,
        "geolocation": geolocation,
        "client_hints": client_hints,
    }
    if not stealth_args:
        given = [name for name, value in fingerprint_options.items() if value is not None]
        if given:
            raise ValueError(
                f"stealth_args=False launches SunBrowser without a fingerprint; remove {', '.join(given)}"
            )
    fp = (
        resolve_fingerprint(
            platform_key=platform_key,
            chrome_version=chrome_version,
            user_data_dir=user_data_dir,
            **fingerprint_options,
        )
        if stealth_args
        else None
    )
    normalized_proxy = normalize_proxy(proxy)
    base_args = [
        "--disable-background-mode",
        "--protected-disable-safe-open",
        f"--protected-starttime={now}",
        f"--disable-features={SUNBROWSER_DISABLED_FEATURES}",
        f"--enable-features={playwright_enabled_features()}",
    ]
    # Google Docs Offline is part of the default profile; it is skipped with a
    # warning when the Chrome Web Store is unreachable.
    extensions = list(extension_paths or [])
    if google_docs_offline:
        google_docs = prepare_google_docs_offline(chrome_version, cache_dir)
        if google_docs:
            extensions.insert(0, google_docs)
    if extensions:
        ext_value = ",".join(str(Path(p).resolve()) for p in extensions)
        base_args.extend([f"--load-extension={ext_value}", f"--disable-extensions-except={ext_value}"])

    cleanup: Any = lambda: None  # noqa: E731
    if fp is not None:
        extended: dict[str, Any] = {
            "UserId": fp["user_id"],
            "Langs": ",".join(langs),
            "AcceptLang": build_accept_language(langs),
            "ScreenSize": f"{fp['screen'][0]},{fp['screen'][1]}",
            "HardwareConcurrency": fp["hardware_concurrency"],
            "DeviceMemory": fp["device_memory"],
            "Platform": fp["platform"],
            "CanvasMark": fp["canvas_mark"],
            "WebGLMark": fp["webgl_mark"],
            "AudioFp": fp["audio_fp"],
            "ClientRectFp": fp["client_rect_fp"],
            "StartTime": now,
            **({"TimeZone": timezone} if timezone else {}),
            **({"WebGLFP": fp["webgl_fp"]} if fp["webgl_fp"] else {}),
            **({"CookiesFile": fp["cookies_file"]} if fp["cookies_file"] else {}),
            **({"CustomIcon": fp["custom_icon"]} if fp["custom_icon"] else {}),
            **({"EnableDoNotTrack": True} if fp["do_not_track"] else {}),
            **({"DisableSavePassword": True} if fp["disable_save_password"] else {}),
        }
        # "native" keeps the host's WebRTC: neither branch applies.
        if not fp["webrtc"] or fp["webrtc"] == "disabled":
            extended["DisableWebRTC"] = True
        elif isinstance(fp["webrtc"], dict):
            extended["WebRTCAddress"] = fp["webrtc"].get("address", "")
            if fp["webrtc"].get("local_address"):
                extended["WebRTCLocalAddress"] = fp["webrtc"]["local_address"]
            if "allow_scan_ports" in fp["webrtc"]:
                extended["AllowScanPorts"] = fp["webrtc"]["allow_scan_ports"]
        if fp["geolocation"]:
            geo = fp["geolocation"]
            extended["Geoposition"] = f"{geo['latitude']},{geo['longitude']},{geo.get('accuracy', 100)}"
        extended.update(fp["extended_params"])

        # AdsPower mirrors sunBrowserParams into StaticConfig (except a small set);
        # SunBrowser reads several fields (DisableWebRTC, WebRTCAddress, ...) from there.
        static_excluded = {
            "CustomIcon",
            "WebGLFP",
            "StaticConfig",
            "CookiesFile",
            "DynamicConfig",
            "Geoposition",
            "TimeZone",
        }
        static_config: dict[str, Any] = {
            **{k: v for k, v in extended.items() if k not in static_excluded},
            "Langs": ",".join(langs),
            "AcceptLang": build_accept_language(langs),
            "UserAgentMetadata": fp["client_hints"],
            **({"TimeZone": timezone} if timezone else {}),
            **(
                {"DisableJsDebugger": fp["disable_js_debugger"] if fp["disable_js_debugger"] is not None else True}
                if (cdp_mask or fp["disable_js_debugger"])
                else {}
            ),
            **(
                {"AutomationControlled": fp["automation_controlled"]}
                if fp["automation_controlled"] is not None
                else {}
            ),
            **fp["static_config"],
        }

        config_dir = tempfile.mkdtemp(prefix="micrybrowser-")
        cleanup = lambda: shutil.rmtree(config_dir, ignore_errors=True)  # noqa: E731
        try:
            static_path = Path(config_dir) / "static.cfg"
            dynamic_path = Path(config_dir) / "dynamic.cfg"
            static_path.write_text(custom_base64_encode(json.dumps(static_config)), encoding="utf-8")
            dynamic_path.write_text(
                custom_base64_encode(json.dumps({"TimeZone": timezone} if timezone else {})),
                encoding="utf-8",
            )
            extended["StaticConfig"] = str(static_path)
            extended["DynamicConfig"] = str(dynamic_path)
            if not fp["webgl_fp"] and fp["webgl"]:
                webgl_path = Path(config_dir) / "webgl.json"
                webgl_path.write_text(json.dumps(build_webgl_config(platform_key, fp["webgl"])), encoding="utf-8")
                extended["WebGLFP"] = str(webgl_path)
        except BaseException:
            cleanup()
            raise

        base_args.extend(
            [
                f"--window-size={fp['screen'][0]},{fp['screen'][1]}",
                f"--protected-userid={fp['user_id']}",
                f"--protected-screensize={fp['screen'][0]},{fp['screen'][1]}",
                f"--protected-platform={fp['platform']}",
                f"--protected-hardwareconcurrency={fp['hardware_concurrency']}",
                f"--protected-devicememory={fp['device_memory']}",
                f"--protected-canvasmark={fp['canvas_mark']}",
                f"--protected-webglmark={fp['webgl_mark']}",
                f"--protected-audiofp={fp['audio_fp']}",
                f"--protected-clientrectfp={fp['client_rect_fp']}",
            ]
        )
        base_args.append(f"--extended-parameters={custom_base64_encode(json.dumps(extended))}")
        if not headless or platform_key.startswith("windows"):
            base_args.append("--ignore-gpu-blocklist")
        if not platform_key.startswith("windows"):
            # A Linux server lacks what a desktop with the reported GPU exposes: without an
            # audio stack Chromium lists no media devices, and without a GPU it offers no
            # WebGPU adapter (SwiftShader stands in, reported as the preset GPU).
            if not _linux_has_audio():
                base_args.append("--use-fake-device-for-media-stream")
            if fp["webgl"] or fp["webgl_fp"]:
                base_args.append("--enable-unsafe-webgpu")
    # Plain Chromium switches: applied without the fingerprint too when asked for.
    ua = user_agent or (build_user_agent(platform_key, chrome_version) if fp is not None else None)
    if ua:
        base_args.append(f"--user-agent={ua}")
    if fp is not None or locale or languages:
        base_args.append(f"--lang={locale_value}")

    proxy_args: list[str] = []
    if normalized_proxy:
        server = normalized_proxy["server"]
        # Chromium gets ip:port without credentials; a local relay authenticates upstream.
        if needs_relay(normalized_proxy):
            try:
                relay = ProxyRelay(normalized_proxy)
            except BaseException:
                cleanup()
                raise
            remove_config = cleanup

            def cleanup() -> None:
                try:
                    relay.close()
                finally:
                    remove_config()

            server = relay.server
        proxy_args.append(f"--proxy-server={server}")
        if normalized_proxy.get("bypass"):
            proxy_args.append(f"--proxy-bypass-list={normalized_proxy['bypass']}")
    final_args = merge_args(base_args, proxy_args + list(args or []))
    env = dict(os.environ)
    if cdp_mask:
        env["DISABLE_CONSOLE_OUT"] = "true"
        env["REFUSE_JS_DEBUGGER"] = "true"
    if timezone:
        env["TZ"] = timezone
    if not platform_key.startswith("windows"):
        # Chromium on Linux takes its UI and Intl locale from the environment, not --lang.
        env["LANGUAGE"] = locale_value.replace("-", "_")
    return {"args": final_args, "env": env, "cleanup": cleanup, "extensions": extensions}
