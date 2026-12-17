"""Proxy parsing for Playwright and SunBrowser extended parameters."""

from __future__ import annotations

from typing import Any, Mapping
from urllib.parse import unquote, urlparse


def normalize_proxy(proxy: str | Mapping[str, Any] | None) -> dict[str, str] | None:
    if not proxy:
        return None
    if isinstance(proxy, Mapping):
        result = {"server": str(proxy["server"])}
        for key in ("bypass", "username", "password"):
            if proxy.get(key):
                result[key] = str(proxy[key])
        return result
    raw = str(proxy)
    if "://" not in raw:
        raw = "http://" + raw
    parsed = urlparse(raw)
    username = unquote(parsed.username) if parsed.username else None
    password = unquote(parsed.password) if parsed.password else None
    host = parsed.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = f":{parsed.port}" if parsed.port else ""
    server = f"{parsed.scheme}://{host}{port}"
    result = {"server": server}
    if username:
        result["username"] = username
    if password:
        result["password"] = password
    return result


def is_socks_proxy(proxy: Mapping[str, Any] | None) -> bool:
    if not proxy:
        return False
    server = str(proxy.get("server", ""))
    return server.lower().startswith(("socks4://", "socks5://", "socks://"))
