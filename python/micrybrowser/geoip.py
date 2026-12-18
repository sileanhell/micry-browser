"""Optional geoip resolution for proxy timezone/locale: one plain HTTP request
to ip-api.com through the same proxy tunnel the browser relay uses.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, Mapping

from ._version import __version__ as WRAPPER_VERSION
from .proxy import normalize_proxy, open_tunnel, run_in_proxy_loop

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

_GEO_HOST = "ip-api.com"
_GEO_PATH = "/json/?fields=status,countryCode,timezone,query"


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


async def _fetch_geo(proxy: Mapping[str, Any] | None, timeout: float) -> Any:
    reader, writer = await asyncio.wait_for(open_tunnel(proxy, _GEO_HOST, 80), timeout)
    try:
        request = (
            f"GET {_GEO_PATH} HTTP/1.1\r\n"
            f"Host: {_GEO_HOST}\r\n"
            f"User-Agent: micrybrowser/{WRAPPER_VERSION}\r\n"
            "Accept: application/json\r\n"
            "Connection: close\r\n\r\n"
        )
        writer.write(request.encode("ascii"))
        raw = await asyncio.wait_for(reader.read(), timeout)
    finally:
        writer.close()
    text = raw.decode("utf-8", errors="replace")
    header_end = text.find("\r\n\r\n")
    if header_end < 0:
        raise OSError("Invalid geoip HTTP response")
    headers = text[:header_end].lower()
    status = int(headers.split(" ")[1]) if len(headers.split(" ")) > 1 else 0
    if status != 200:
        raise OSError(f"geoip HTTP {status}")
    body = text[header_end + 4 :]
    if "transfer-encoding: chunked" in headers:
        body = _decode_chunked(body)
    return json.loads(body)


def resolve_geoip_sync(proxy: str | Mapping[str, Any] | None = None, timeout_ms: int = 12000) -> dict[str, Any] | None:
    normalized = normalize_proxy(proxy)
    try:
        return _parse_geo(run_in_proxy_loop(_fetch_geo(normalized, timeout_ms / 1000.0)))
    except Exception:  # noqa: BLE001 - geoip is optional
        return None


async def resolve_geoip_async(proxy: str | Mapping[str, Any] | None = None, timeout_ms: int = 12000) -> dict[str, Any] | None:
    normalized = normalize_proxy(proxy)
    try:
        return _parse_geo(await _fetch_geo(normalized, timeout_ms / 1000.0))
    except Exception:  # noqa: BLE001 - geoip is optional
        return None
