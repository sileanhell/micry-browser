from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from micrybrowser import (
    binary_info,
    build_accept_language,
    build_user_agent,
    custom_base64_decode,
    custom_base64_encode,
    resolve_fingerprint,
    resolve_languages,
)
from micrybrowser._manifest import MANIFEST as BUNDLED_MANIFEST
from micrybrowser.download import install_build
from micrybrowser.config import get_executable_relative_path, get_platform_key
from micrybrowser.human.config import resolve_config
from micrybrowser.proxy import ProxyRelay, _pipe, needs_relay, normalize_proxy, open_tunnel


def test_custom_base64_roundtrip():
    value = json.dumps({"UserId": "abc+/=", "ScreenSize": "1920,1080"})
    encoded = custom_base64_encode(value)
    assert custom_base64_decode(encoded) == value
    assert "+" not in encoded and "/" not in encoded


def test_user_agent_and_languages():
    assert "Windows NT 10.0; Win64; x64" in build_user_agent("windows-x64", "158.0.8127.37")
    assert "Chrome/158.0.0.0" in build_user_agent("windows-x64", "158.0.8127.37")
    assert "X11; Linux x86_64" in build_user_agent("linux-x64", "158.0.8127.37")
    assert build_accept_language(["en-US", "en"]) == "en-US,en;q=0.9"
    assert resolve_languages(locale="de-DE") == ["de-DE", "de"]
    assert resolve_languages(languages=["fr-FR", "fr"]) == ["fr-FR", "fr"]


def test_fingerprint_defaults_and_marks():
    user_id = "MDEyMzQ1Njc4OWFiY2RlZg"
    fp = resolve_fingerprint(
        {
            "user_id": user_id,
            "screen": [1600, 900],
            "platform": "Win32",
            "hardware_concurrency": 8,
            "device_memory": 8,
        },
        platform_key="windows-x64",
        chrome_version="158.0.8127.37",
    )
    assert fp["user_id"] == user_id
    assert fp["screen"] == (1600, 900)
    assert fp["platform"] == "Win32"
    assert fp["hardware_concurrency"] == 8
    assert fp["device_memory"] == 8
    assert fp["canvas_mark"] == user_id
    assert fp["webgl_mark"] == user_id
    assert fp["client_hints"]["platform"] == "Windows"
    assert fp["client_hints"]["uaFullVersion"] == "158.0.8127.37"
    assert fp["automation_controlled"] is None


def test_persistent_profile_keeps_identity():
    with tempfile.TemporaryDirectory() as tmp:
        first = resolve_fingerprint(platform_key="windows-x64", chrome_version="158.0.8127.37", user_data_dir=tmp)
        second = resolve_fingerprint(platform_key="windows-x64", chrome_version="158.0.8127.37", user_data_dir=tmp)
        assert first["user_id"] == second["user_id"]
        assert first["canvas_mark"] == second["canvas_mark"]
        assert first["audio_fp"] == second["audio_fp"]
        assert first["webgl_mark"] == second["webgl_mark"]
        assert first["webgl"] == second["webgl"]
        assert first["screen"] == second["screen"]
        assert first["client_rect_fp"] == second["client_rect_fp"]
        custom = resolve_fingerprint(
            {"user_id": "custom-profile-id"},
            platform_key="windows-x64",
            chrome_version="158.0.8127.37",
            user_data_dir=tmp,
        )
        assert custom["user_id"] == "custom-profile-id"
        assert custom["canvas_mark"] == "custom-profile-id"
        assert custom["webgl_mark"] == "custom-profile-id"


def test_bundled_manifest_pins_every_platform():
    assert BUNDLED_MANIFEST["schema"] == 1
    for platform_key in ("windows-x64", "linux-x64"):
        entry = BUNDLED_MANIFEST["platforms"][platform_key]
        assert entry["kernel"].isdigit()
        assert entry["url"].endswith(".zip")
        assert len(entry["md5"]) == 32
        assert entry["chrome_version"].split(".")[0] == entry["kernel"], platform_key


def test_binary_info_without_download():
    with tempfile.TemporaryDirectory() as tmp:
        platform_key = get_platform_key()
        entry = BUNDLED_MANIFEST["platforms"][platform_key]
        info = binary_info(cache_dir=tmp)
        assert info["platform"] == platform_key
        assert info["kernel"] == entry["kernel"]
        assert info["installed"] is False
        assert info["binary_path"].endswith(str(get_executable_relative_path(platform_key)))
        assert info["download_url"] == entry["url"]


def test_downloads_default_to_sunbrowser_next_to_entry_script(tmp_path: Path):
    script = tmp_path / "bot.py"
    script.write_text("from micrybrowser.config import get_cache_dir\nprint(get_cache_dir())\n")
    env = {k: v for k, v in os.environ.items() if k != "MICRYBROWSER_CACHE_DIR"}
    package_root = str(Path(__file__).resolve().parents[1])
    env["PYTHONPATH"] = os.pathsep.join(filter(None, [package_root, env.get("PYTHONPATH")]))
    run = subprocess.run(
        [sys.executable, str(script)], cwd=Path.home(), env=env, capture_output=True, text=True, check=True
    )
    assert run.stdout.strip() == str(tmp_path.resolve() / ".sunbrowser")


def test_proxy_normalization():
    parsed = normalize_proxy("http://user:pass@proxy.example:8080")
    assert parsed == {"server": "http://proxy.example:8080", "username": "user", "password": "pass"}
    obj = normalize_proxy({"server": "socks5://host:1080", "bypass": ".google.com", "username": "u", "password": "p"})
    assert obj["server"] == "socks5://host:1080"
    assert obj["bypass"] == ".google.com"


async def _splice(reader, writer, host: str, port: int, reply: bytes) -> None:
    remote_reader, remote_writer = await asyncio.open_connection(host, port)
    writer.write(reply)
    await asyncio.gather(_pipe(reader, remote_writer), _pipe(remote_reader, writer))


async def _fake_http_proxy(reader, writer) -> None:
    """Upstream HTTP proxy that requires u:p."""
    head = (await reader.readuntil(b"\r\n\r\n")).decode()
    if f"Proxy-Authorization: Basic {base64.b64encode(b'u:p').decode()}" not in head:
        writer.write(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
        writer.close()
        return
    host, port = head.split(" ")[1].rsplit(":", 1)
    await _splice(reader, writer, host, int(port), b"HTTP/1.1 200 Connection established\r\n\r\n")


async def _fake_socks5_proxy(reader, writer) -> None:
    """Upstream SOCKS5 proxy that requires u:p."""
    await reader.readexactly((await reader.readexactly(2))[1])
    writer.write(b"\x05\x02")
    user = await reader.readexactly((await reader.readexactly(2))[1])
    password = await reader.readexactly((await reader.readexactly(1))[0])
    if (user, password) != (b"u", b"p"):
        writer.write(b"\x01\x01")
        writer.close()
        return
    writer.write(b"\x01\x00")
    await reader.readexactly(4)
    host = socket.inet_ntoa(await reader.readexactly(4))
    port = int.from_bytes(await reader.readexactly(2), "big")
    await _splice(reader, writer, host, port, b"\x05\x00\x00\x01" + bytes(6))


async def _echo(reader, writer) -> None:
    await _pipe(reader, writer)


def test_proxy_relay_gives_browser_credential_free_socks5_endpoint():
    assert needs_relay(normalize_proxy("socks5://u:p@host:1080"))
    assert needs_relay(normalize_proxy("socks5h://host:1080"))
    assert not needs_relay(normalize_proxy("host:8080"))

    async def scenario() -> None:
        echo = await asyncio.start_server(_echo, "127.0.0.1", 0)
        echo_port = echo.sockets[0].getsockname()[1]
        for scheme, handler in (("http", _fake_http_proxy), ("socks5", _fake_socks5_proxy)):
            upstream = await asyncio.start_server(handler, "127.0.0.1", 0)
            port = upstream.sockets[0].getsockname()[1]
            relay = ProxyRelay(normalize_proxy(f"{scheme}://u:p@127.0.0.1:{port}"))
            denied = ProxyRelay(normalize_proxy(f"{scheme}://u:wrong@127.0.0.1:{port}"))
            try:
                assert re.fullmatch(r"socks5://127\.0\.0\.1:\d+", relay.server)
                reader, writer = await open_tunnel(normalize_proxy(relay.server), "127.0.0.1", echo_port)
                writer.write(b"ping")
                assert await reader.readexactly(4) == b"ping"
                writer.close()
                with pytest.raises(OSError, match="could not reach"):
                    await open_tunnel(normalize_proxy(denied.server), "127.0.0.1", echo_port)
            finally:
                relay.close()
                denied.close()
                upstream.close()
        echo.close()

    asyncio.run(scenario())


def test_zip_extraction_and_symlink():
    from micrybrowser.download import _extract_zip

    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        zip_path = tmp_path / "test.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            info = zipfile.ZipInfo("dir/hello.txt")
            info.external_attr = 0o100644 << 16
            zf.writestr(info, "hello micrybrowser")
            link = zipfile.ZipInfo("dir/link.txt")
            link.external_attr = (0o120777 << 16)
            zf.writestr(link, "hello.txt")
        out = tmp_path / "out"
        _extract_zip(zip_path, out)
        assert (out / "dir" / "hello.txt").read_text() == "hello micrybrowser"
        if os.name == "posix":
            assert (out / "dir" / "link.txt").is_symlink()


def test_zip_rejects_symlink_outside_target():
    from micrybrowser.download import _extract_zip

    with tempfile.TemporaryDirectory() as tmp:
        zip_path = Path(tmp) / "test.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            link = zipfile.ZipInfo("dir/link")
            link.external_attr = 0o120777 << 16
            zf.writestr(link, "../../outside")
        with pytest.raises(RuntimeError, match="escapes the archive"):
            _extract_zip(zip_path, Path(tmp) / "out")


def test_caller_feature_switches_merge_with_ours():
    from micrybrowser.sunbrowser import merge_args

    args = merge_args(
        ["--disable-features=A,B,C", "--lang=en"],
        ["--disable-features=D", "--enable-features=B:p/1", "--lang=de", "about:blank"],
    )
    assert args == ["--disable-features=A,C,D", "--lang=de", "--enable-features=B:p/1", "about:blank"]


def _fake_build(cache: Path, url: str) -> dict:
    """Cache dir + build entry for a one-file SunBrowser archive served from ``url``."""
    platform_key = get_platform_key()
    exe = get_executable_relative_path(platform_key).as_posix()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        info = zipfile.ZipInfo(exe)
        info.external_attr = 0o100755 << 16
        zf.writestr(info, "#!/bin/sh\n")
    archive = buf.getvalue()
    md5 = hashlib.md5(archive).hexdigest()
    entry = {"platform": platform_key, "system": "test", "kernel": "1", "release": "2", "url": url, "md5": md5}
    platform_dir = cache / "browsers" / platform_key
    platform_dir.mkdir(parents=True)
    return {
        "platform": platform_key,
        "archive": archive,
        "md5": md5,
        "entry": entry,
        "platform_dir": platform_dir,
        "install_dir": platform_dir / "1-2",
    }


def test_install_resumes_partial_download_and_takes_over_dead_installers_lock():
    ranges: list[str | None] = []
    served: dict[str, bytes] = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server API
            ranges.append(self.headers.get("Range"))
            match = re.match(r"bytes=(\d+)-", self.headers.get("Range") or "")
            start = int(match.group(1)) if match else 0
            self.send_response(206 if start else 200)
            self.send_header("Content-Length", str(len(served["archive"]) - start))
            self.end_headers()
            self.wfile.write(served["archive"][start:])

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            build = _fake_build(cache, f"http://127.0.0.1:{server.server_address[1]}/build.zip")
            served["archive"] = build["archive"]
            downloads = cache / "downloads"
            downloads.mkdir()
            half = len(build["archive"]) // 2
            (downloads / f"{build['md5']}.zip.part").write_bytes(build["archive"][:half])
            # Lock left behind by an installer that was killed (fresh heartbeat, dead pid).
            dead = subprocess.Popen([sys.executable, "-c", ""])
            dead.wait()
            (build["platform_dir"] / "1-2.lock").write_text(f"{dead.pid}@{socket.gethostname()}")

            binary_path = install_build(build["entry"], build["platform"], cache)

            assert ranges == [f"bytes={half}-"]
            assert binary_path == str(build["install_dir"] / get_executable_relative_path(build["platform"]))
            assert Path(binary_path).read_text() == "#!/bin/sh\n"
            assert list(downloads.iterdir()) == []
            assert [p.name for p in build["platform_dir"].iterdir()] == ["1-2"]
    finally:
        server.shutdown()
        server.server_close()


def test_second_installer_waits_for_lock_holder():
    with tempfile.TemporaryDirectory() as tmp:
        cache = Path(tmp)
        # Port 9 (discard) refuses connections: any download attempt would fail the test.
        build = _fake_build(cache, "http://127.0.0.1:9/build.zip")
        lock = build["platform_dir"] / "1-2.lock"
        lock.write_text(f"{os.getpid()}@{socket.gethostname()}")
        exe = build["install_dir"] / get_executable_relative_path(build["platform"])

        def finish_install() -> None:
            # The lock holder finishes: binary first, marker last.
            exe.parent.mkdir(parents=True)
            exe.write_text("#!/bin/sh\n")
            exe.chmod(0o755)
            (build["install_dir"] / ".micrybrowser-complete").write_text(build["md5"])

        timer = threading.Timer(0.3, finish_install)
        timer.start()
        binary_path = install_build(build["entry"], build["platform"], cache)
        timer.join()
        assert binary_path == str(exe)
        assert lock.exists(), "the waiter must not touch the holder's lock"


def test_humanize_presets():
    default = resolve_config("default")
    careful = resolve_config("careful")
    assert default.typing_delay > 0
    assert careful.typing_delay >= default.typing_delay


def test_sunbrowser_args_keep_mediarouter_enabled():
    from micrybrowser.sunbrowser import create_sunbrowser_plan

    plan = create_sunbrowser_plan(
        platform_key="windows-x64",
        chrome_version="158.0.8127.37",
        headless=True,
        google_docs_offline=False,
    )
    try:
        disabled = next(arg for arg in plan["args"] if arg.startswith("--disable-features="))
        assert "MediaRouter" not in disabled, disabled
        assert "--disable-blink-features=AutomationControlled" not in plan["args"]
    finally:
        plan["cleanup"]()


def test_no_stealth_keeps_host_fingerprint_but_applies_user_agent_and_locale(tmp_path: Path):
    from micrybrowser.sunbrowser import create_sunbrowser_plan

    common = {"platform_key": "linux-x64", "chrome_version": "158.0.8127.37", "google_docs_offline": False}
    with pytest.raises(ValueError, match="remove screen"):
        create_sunbrowser_plan(**common, stealth_args=False, screen=[800, 600])
    plan = create_sunbrowser_plan(
        **common, stealth_args=False, user_agent="UA", locale="de-DE", user_data_dir=tmp_path
    )
    plan["cleanup"]()
    assert "--user-agent=UA" in plan["args"]
    assert "--lang=de-DE" in plan["args"]
    assert not any(arg.startswith("--extended-parameters=") for arg in plan["args"])
    assert list(tmp_path.iterdir()) == []


def test_webrtc_disabled_by_default_and_kept_with_native():
    from micrybrowser.sunbrowser import create_sunbrowser_plan

    def params_of(webrtc: str | None) -> dict:
        plan = create_sunbrowser_plan(
            platform_key="linux-x64", chrome_version="158.0.8127.37", google_docs_offline=False, webrtc=webrtc
        )
        plan["cleanup"]()
        encoded = next(a for a in plan["args"] if a.startswith("--extended-parameters="))
        return json.loads(custom_base64_decode(encoded[len("--extended-parameters="):]))

    assert params_of(None)["DisableWebRTC"] is True
    assert "DisableWebRTC" not in params_of("native")


def test_profiles_report_platform_gpu_unless_webgl_native(tmp_path: Path):
    from micrybrowser.sunbrowser import create_sunbrowser_plan, webgl_preset_for

    user_id = "MDEyMzQ1Njc4OWFiY2RlZg"

    def webgl_config_of(fingerprint: dict) -> dict | None:
        plan = create_sunbrowser_plan(
            platform_key="linux-x64",
            chrome_version="158.0.8127.37",
            fingerprint={"user_id": user_id, **fingerprint},
            google_docs_offline=False,
        )
        try:
            encoded = next(a for a in plan["args"] if a.startswith("--extended-parameters="))
            path = json.loads(custom_base64_decode(encoded[len("--extended-parameters="):])).get("WebGLFP")
            return json.loads(Path(path).read_text(encoding="utf-8")) if path else None
        finally:
            plan["cleanup"]()

    # Same user_id -> same GPU in the JS package (tests/unit.ts).
    assert webgl_preset_for("linux-x64", user_id)["renderer"] == "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)"
    assert webgl_preset_for("windows-x64", user_id)["renderer"] == "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)"

    config = webgl_config_of({})
    assert config["UNMASKED_VENDOR_WEBGL"] == "Google Inc. (Intel)"
    assert config["UNMASKED_RENDERER_WEBGL"] == webgl_preset_for("linux-x64", user_id)["renderer"]
    assert config["MAX_TEXTURE_SIZE"] == 16384
    assert config["GPUAdapterInfo"] == {"vendor": "intel", "architecture": "gen-9"}

    custom = webgl_config_of({"webgl": {"vendor": "Google Inc. (AMD)", "renderer": "ANGLE (AMD, X, OpenGL 4.6)"}})
    assert custom["UNMASKED_RENDERER_WEBGL"] == "ANGLE (AMD, X, OpenGL 4.6)"
    assert "GPUAdapterInfo" not in custom

    assert webgl_config_of({"webgl": "native"}) is None

    first = resolve_fingerprint({"webgl": "native"}, "linux-x64", "158.0.8127.37", tmp_path)
    second = resolve_fingerprint(None, "linux-x64", "158.0.8127.37", tmp_path)
    assert first["webgl"] is None
    assert second["webgl"] is None, "a native profile stays native"
