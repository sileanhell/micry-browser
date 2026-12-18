"""Optional geoip resolution for proxy timezone/locale.

HTTP proxies use Playwright's request API. SOCKS5 proxies (with optional
username/password auth, which Chromium/Playwright cannot pass natively) use a
small SOCKS5 HTTP client below.
"""

from __future__ import annotations

import asyncio
import json
import socket
import struct
from typing import Any, Mapping
from urllib.parse import urlparse

from ._version import __version__ as WRAPPER_VERSION
from .proxy import is_socks_proxy, normalize_proxy

COUNTRY_LOCALE: dict[str, str] = {
    "US": "en-US",
    "GB": "en-GB",
    "CA": "en-CA",
    "AU": "en-AU",
    "DE": "de-DE",
    "AT": "de-AT",
    "CH": "de-CH",
    "FR": "fr-FR",
    "ES": "es-ES",
    "IT": "it-IT",
    "NL": "nl-NL",
    "BE": "nl-BE",
    "PL": "pl-PL",
    "PT": "pt-PT",
    "BR": "pt-BR",
    "RU": "ru-RU",
    "UA": "uk-UA",
    "TR": "tr-TR",
    "JP": "ja-JP",
    "KR": "ko-KR",
    "CN": "zh-CN",
    "TW": "zh-TW",
    "HK": "zh-HK",
    "IN": "en-IN",
    "ID": "id-ID",
    "VN": "vi-VN",
    "TH": "th-TH",
    "MY": "ms-MY",
    "SG": "en-SG",
    "PH": "en-PH",
    "MX": "es-MX",
    "AR": "es-AR",
    "CL": "es-CL",
    "CO": "es-CO",
    "ZA": "en-ZA",
    "AE": "ar-AE",
    "SA": "ar-SA",
    "IL": "he-IL",
    "SE": "sv-SE",
    "NO": "nb-NO",
    "DK": "da-DK",
    "FI": "fi-FI",
    "CZ": "cs-CZ",
    "RO": "ro-RO",
    "HU": "hu-HU",
    "GR": "el-GR",
    "MD": "ro-MD",
}

_GEO_URL = "http://ip-api.com/json/?fields=status,countryCode,timezone,query"


def _parse_geo(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict) or data.get("status") != "success":
        return None
    country = data.get("countryCode")
    return {
        "ip": data.get("query"),
        "country_code": country,
        "timezone": data.get("timezone"),
        "locale": COUNTRY_LOCALE.get(country or "", "en-US"),
    }


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    chunks: list[bytes] = []
    remaining = n
    while remaining > 0:
        data = sock.recv(remaining)
        if not data:
            raise OSError("SOCKS5 connection closed early")
        chunks.append(data)
        remaining -= len(data)
    return b"".join(chunks)


def _decode_chunked(text: str) -> str:
    out: list[str] = []
    pos = 0
    while pos < len(text):
        line_end = text.find("\r\n", pos)
        if line_end < 0:
            break
        size = int(text[pos:line_end].split(";")[0].strip(), 16)
        pos = line_end + 2
        if size == 0:
            break
        out.append(text[pos : pos + size])
        pos += size + 2
    return "".join(out)


def _socks5_http_get(proxy: Mapping[str, Any], url: str, timeout: float) -> Any:
    proxy_url = urlparse(str(proxy["server"]))
    proxy_host = proxy_url.hostname or ""
    proxy_port = proxy_url.port or 1080
    target = urlparse(url)
    target_host = target.hostname or ""
    target_port = target.port or 80
    target_path = target.path or "/"
    if target.query:
        target_path += "?" + target.query

    with socket.create_connection((proxy_host, proxy_port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        has_auth = bool(proxy.get("username") or proxy.get("password"))
        sock.sendall(bytes([5, 2, 0, 2]) if has_auth else bytes([5, 1, 0]))
        method = _recv_exact(sock, 2)
        if method[0] != 5:
            raise OSError("Invalid SOCKS5 greeting")
        if method[1] == 2:
            user = str(proxy.get("username", "")).encode("utf-8")
            password = str(proxy.get("password", "")).encode("utf-8")
            sock.sendall(bytes([1, len(user)]) + user + bytes([len(password)]) + password)
            auth = _recv_exact(sock, 2)
            if auth[0] != 1 or auth[1] != 0:
                raise OSError("SOCKS5 authentication failed")
        elif method[1] != 0:
            raise OSError(f"SOCKS5 method not accepted: {method[1]}")

        host_bytes = target_host.encode("utf-8")
        sock.sendall(
            bytes([5, 1, 0, 3, len(host_bytes)])
            + host_bytes
            + struct.pack(">H", target_port)
        )
        head = _recv_exact(sock, 4)
        if head[0] != 5 or head[1] != 0:
            raise OSError(f"SOCKS5 connect failed: {head[1]}")
        atyp = head[3]
        if atyp == 1:
            _recv_exact(sock, 6)
        elif atyp == 4:
            _recv_exact(sock, 18)
        elif atyp == 3:
            length = _recv_exact(sock, 1)[0]
            _recv_exact(sock, length + 2)
        else:
            raise OSError(f"SOCKS5 unknown address type: {atyp}")

        request = (
            f"GET {target_path} HTTP/1.1\r\n"
            f"Host: {target_host}\r\n"
            f"User-Agent: micrybrowser/{WRAPPER_VERSION}\r\n"
            "Accept: application/json\r\n"
            "Connection: close\r\n\r\n"
        )
        sock.sendall(request.encode("ascii"))
        chunks: list[bytes] = []
        while True:
            data = sock.recv(65536)
            if not data:
                break
            chunks.append(data)
        text = b"".join(chunks).decode("utf-8", errors="replace")
        header_end = text.find("\r\n\r\n")
        if header_end < 0:
            raise OSError("Invalid HTTP response through SOCKS5")
        headers = text[:header_end].lower()
        status = int(headers.split(" ")[1]) if len(headers.split(" ")) > 1 else 0
        if status != 200:
            raise OSError(f"HTTP {status} through SOCKS5")
        body = text[header_end + 4 :]
        if "transfer-encoding: chunked" in headers:
            body = _decode_chunked(body)
        return json.loads(body)


def resolve_geoip_sync(proxy: str | Mapping[str, Any] | None = None, timeout_ms: int = 12000) -> dict[str, Any] | None:
    normalized = normalize_proxy(proxy)
    if normalized and is_socks_proxy(normalized):
        try:
            return _parse_geo(_socks5_http_get(normalized, _GEO_URL, timeout_ms / 1000.0))
        except Exception:  # noqa: BLE001
            return None

    from ._driver_patch import acquire_sync_playwright, release_sync_playwright

    shared = acquire_sync_playwright()
    try:
        kwargs: dict[str, Any] = {"timeout": timeout_ms, "ignore_https_errors": True}
        if normalized:
            kwargs["proxy"] = normalized
        ctx = shared["playwright"].request.new_context(**kwargs)
        try:
            resp = ctx.get(_GEO_URL)
            if not resp.ok:
                return None
            return _parse_geo(resp.json())
        finally:
            ctx.dispose()
    except Exception:  # noqa: BLE001 - geoip is optional
        return None
    finally:
        release_sync_playwright(shared)


async def resolve_geoip_async(proxy: str | Mapping[str, Any] | None = None, timeout_ms: int = 12000) -> dict[str, Any] | None:
    normalized = normalize_proxy(proxy)
    if normalized and is_socks_proxy(normalized):
        try:
            data = await asyncio.to_thread(_socks5_http_get, normalized, _GEO_URL, timeout_ms / 1000.0)
            return _parse_geo(data)
        except Exception:  # noqa: BLE001
            return None

    from playwright.async_api import async_playwright

    pw = await async_playwright().start()
    try:
        kwargs: dict[str, Any] = {"timeout": timeout_ms, "ignore_https_errors": True}
        if normalized:
            kwargs["proxy"] = normalized
        ctx = await pw.request.new_context(**kwargs)
        try:
            resp = await ctx.get(_GEO_URL)
            if not resp.ok:
                return None
            return _parse_geo(await resp.json())
        finally:
            await ctx.dispose()
    except Exception:  # noqa: BLE001
        return None
    finally:
        await pw.stop()
