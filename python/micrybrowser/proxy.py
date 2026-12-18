"""Proxy parsing, tunnels through upstream proxies, and the local relay Chromium connects to."""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import re
import ssl
import threading
from functools import lru_cache
from typing import Any, Awaitable, Callable, Coroutine, Mapping, TypeVar
from urllib.parse import unquote, urlparse

_T = TypeVar("_T")
_Handshake = Callable[[asyncio.StreamReader, asyncio.StreamWriter, Mapping[str, Any], str, int], Awaitable[None]]

_HANDSHAKE_TIMEOUT = 30.0


def normalize_proxy(proxy: str | Mapping[str, Any] | None) -> dict[str, str] | None:
    if not proxy:
        return None
    if isinstance(proxy, Mapping):
        server = str(proxy["server"])
        # "host:port" means an HTTP proxy, as in Playwright and Chromium.
        result = {"server": server if "://" in server else "http://" + server}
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


# Schemes Chromium's --proxy-server takes as is (it has no way to send SOCKS credentials).
_CHROMIUM_PROXY_SCHEMES = frozenset({"http", "https", "socks4", "socks5"})


def _scheme(proxy: Mapping[str, Any]) -> str:
    return urlparse(str(proxy["server"])).scheme.lower()


def _scheme_info(proxy: Mapping[str, Any]) -> tuple[int, _Handshake]:
    info = _PROXY_SCHEMES.get(_scheme(proxy))
    if info is None:
        raise ValueError(f"Unsupported proxy scheme: {proxy['server']}")
    return info


def needs_relay(proxy: Mapping[str, Any]) -> bool:
    """Proxies with credentials (or a scheme Chromium lacks, such as socks5h) go through a local relay."""
    return bool(proxy.get("username") or proxy.get("password")) or _scheme(proxy) not in _CHROMIUM_PROXY_SCHEMES


_loop: asyncio.AbstractEventLoop | None = None
_loop_lock = threading.Lock()


def run_in_proxy_loop(coro: Coroutine[Any, Any, _T]) -> _T:
    """Run ``coro`` on the daemon loop that serves relays.

    Works from sync code, including code running inside Playwright's sync API loop.
    """
    global _loop
    with _loop_lock:
        if _loop is None:
            _loop = asyncio.new_event_loop()
            threading.Thread(target=_loop.run_forever, name="micrybrowser-proxy", daemon=True).start()
    return asyncio.run_coroutine_threadsafe(coro, _loop).result()


@lru_cache(maxsize=None)
def _tls_context() -> ssl.SSLContext:
    return ssl.create_default_context()


async def open_tunnel(
    proxy: Mapping[str, Any] | None, host: str, port: int
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    """Open a TCP stream to host:port through ``proxy``, or directly without one."""
    if not proxy:
        return await asyncio.open_connection(host, port)
    default_port, handshake = _scheme_info(proxy)
    parsed = urlparse(str(proxy["server"]))
    reader, writer = await asyncio.open_connection(
        parsed.hostname,
        parsed.port or default_port,
        ssl=_tls_context() if parsed.scheme.lower() == "https" else None,
    )
    try:
        await handshake(reader, writer, proxy, host, port)
    except BaseException:
        writer.close()
        raise
    return reader, writer


class ProxyRelay:
    """Local unauthenticated SOCKS5 server that tunnels every connection through ``upstream``,
    so Chromium gets a plain ip:port for any proxy. Runs on the shared proxy loop, which
    serves sync and async Playwright alike.
    """

    def __init__(self, upstream: Mapping[str, Any]) -> None:
        _scheme_info(upstream)
        self._upstream = dict(upstream)
        self._writers: set[asyncio.StreamWriter] = set()
        self._server = run_in_proxy_loop(asyncio.start_server(self._serve, "127.0.0.1", 0))
        port = self._server.sockets[0].getsockname()[1]
        self.server = f"socks5://127.0.0.1:{port}"

    def close(self) -> None:
        run_in_proxy_loop(self._close())

    async def _close(self) -> None:
        self._server.close()
        for writer in list(self._writers):
            writer.close()
        await self._server.wait_closed()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self._writers.add(writer)
        remote_writer: asyncio.StreamWriter | None = None
        try:
            target = await asyncio.wait_for(_socks5_accept(reader, writer), _HANDSHAKE_TIMEOUT)
            if target is None:
                return
            try:
                remote_reader, remote_writer = await asyncio.wait_for(
                    open_tunnel(self._upstream, *target), _HANDSHAKE_TIMEOUT
                )
            except Exception:  # noqa: BLE001 - reported to the browser as a SOCKS failure
                writer.write(_socks5_reply(1))
                return
            self._writers.add(remote_writer)
            writer.write(_socks5_reply(0))
            await asyncio.gather(_pipe(reader, remote_writer), _pipe(remote_reader, writer))
        except Exception:  # noqa: BLE001 - one broken connection must not stop the relay
            pass
        finally:
            for w in (writer, remote_writer):
                if w is not None:
                    self._writers.discard(w)
                    w.close()


async def _socks5_accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> tuple[str, int] | None:
    version, method_count = await reader.readexactly(2)
    if version != 5:
        raise ValueError("Not a SOCKS5 client")
    if 0 not in await reader.readexactly(method_count):
        writer.write(b"\x05\xff")
        return None
    writer.write(b"\x05\x00")
    _, command, _, address_type = await reader.readexactly(4)
    host = await _read_socks_address(reader, address_type)
    port = int.from_bytes(await reader.readexactly(2), "big")
    if command != 1:
        writer.write(_socks5_reply(7))
        return None
    return host, port


def _socks5_reply(code: int) -> bytes:
    return bytes([5, code, 0, 1, 0, 0, 0, 0, 0, 0])


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


async def _http_connect(
    reader: asyncio.StreamReader, writer: asyncio.StreamWriter, proxy: Mapping[str, Any], host: str, port: int
) -> None:
    target = f"[{host}]:{port}" if ":" in host else f"{host}:{port}"
    auth = ""
    if proxy.get("username") or proxy.get("password"):
        token = base64.b64encode(f"{proxy.get('username', '')}:{proxy.get('password', '')}".encode()).decode()
        auth = f"Proxy-Authorization: Basic {token}\r\n"
    writer.write(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n{auth}\r\n".encode())
    head = await reader.readuntil(b"\r\n\r\n")
    status = head.split(b"\r\n", 1)[0].decode("latin-1")
    if not re.match(r"HTTP/1\.[01] 200\b", status):
        raise OSError(f"Proxy CONNECT {target} failed: {status}")


async def _socks5_connect(
    reader: asyncio.StreamReader, writer: asyncio.StreamWriter, proxy: Mapping[str, Any], host: str, port: int
) -> None:
    user = str(proxy.get("username", "")).encode()
    password = str(proxy.get("password", "")).encode()
    if len(user) > 255 or len(password) > 255:
        raise ValueError("SOCKS5 credentials are limited to 255 bytes")
    auth = bool(user or password)
    writer.write(b"\x05\x02\x00\x02" if auth else b"\x05\x01\x00")
    version, method = await reader.readexactly(2)
    if version != 5:
        raise OSError("Invalid SOCKS5 proxy greeting")
    if method == 2 and auth:
        writer.write(bytes([1, len(user)]) + user + bytes([len(password)]) + password)
        if (await reader.readexactly(2))[1] != 0:
            raise OSError("SOCKS5 proxy authentication failed")
    elif method != 0:
        raise OSError(f"SOCKS5 proxy accepts none of the offered auth methods ({method})")
    writer.write(b"\x05\x01\x00" + _socks_address(host) + port.to_bytes(2, "big"))
    _, reply, _, address_type = await reader.readexactly(4)
    if reply != 0:
        raise OSError(f"SOCKS5 proxy could not reach {host}:{port} (code {reply})")
    await _read_socks_address(reader, address_type)
    await reader.readexactly(2)


async def _socks4_connect(
    reader: asyncio.StreamReader, writer: asyncio.StreamWriter, proxy: Mapping[str, Any], host: str, port: int
) -> None:
    ip = _ip_address(host)
    if ip is not None and ip.version == 6:
        raise OSError("SOCKS4 proxies cannot reach IPv6 addresses")
    # SOCKS4a: the address 0.0.0.1 makes the proxy resolve the host name that follows the user id.
    writer.write(
        b"\x04\x01"
        + port.to_bytes(2, "big")
        + (ip.packed if ip else b"\x00\x00\x00\x01")
        + str(proxy.get("username", "")).encode()
        + b"\x00"
        + (b"" if ip else host.encode() + b"\x00")
    )
    status = (await reader.readexactly(8))[1]
    if status != 0x5A:
        raise OSError(f"SOCKS4 proxy could not reach {host}:{port} (code {status})")


def _ip_address(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def _socks_address(host: str) -> bytes:
    ip = _ip_address(host)
    if ip is not None:
        return (b"\x01" if ip.version == 4 else b"\x04") + ip.packed
    name = host.encode()
    if len(name) > 255:
        raise ValueError(f"Host name is too long for SOCKS5: {host}")
    return bytes([3, len(name)]) + name


async def _read_socks_address(reader: asyncio.StreamReader, address_type: int) -> str:
    if address_type == 1:
        return str(ipaddress.IPv4Address(await reader.readexactly(4)))
    if address_type == 3:
        length = (await reader.readexactly(1))[0]
        return (await reader.readexactly(length)).decode()
    if address_type == 4:
        return str(ipaddress.IPv6Address(await reader.readexactly(16)))
    raise ValueError(f"Unknown SOCKS address type {address_type}")


_PROXY_SCHEMES: dict[str, tuple[int, _Handshake]] = {
    "http": (80, _http_connect),
    "https": (443, _http_connect),
    "socks": (1080, _socks5_connect),
    "socks5": (1080, _socks5_connect),
    "socks5h": (1080, _socks5_connect),
    "socks4": (1080, _socks4_connect),
    "socks4a": (1080, _socks4_connect),
}
