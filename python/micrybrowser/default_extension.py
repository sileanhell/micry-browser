"""Google Docs Offline extension downloaded from the Chrome Web Store.

The CRX is downloaded from the official update endpoint, verified against the
extension's public key (so Chrome assigns the real ID
``ghbmnnjooekpmoecnnnilnnbdlolhkhi``), extracted and cached under
``.sunbrowser/extensions/``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import struct
import tempfile
import urllib.request
from pathlib import Path
from typing import Any

from .config import get_cache_dir

GOOGLE_DOCS_OFFLINE_ID = "ghbmnnjooekpmoecnnnilnnbdlolhkhi"
GOOGLE_DOCS_OFFLINE_NAME = "Google Docs Offline"


def _crx_url(chrome_version: str) -> str:
    return (
        "https://clients2.google.com/service/update2/crx"
        f"?response=redirect&prodversion={urllib.request.quote(chrome_version)}"
        f"&acceptformat=crx2,crx3&x=id%3D{GOOGLE_DOCS_OFFLINE_ID}%26uc"
    )


def _extension_id_from_public_key(public_key: bytes) -> str:
    digest = hashlib.sha256(public_key).hexdigest()[:32]
    return "".join(chr(ord("a") + int(ch, 16)) for ch in digest)


def _read_varint(buf: bytes, offset: int) -> tuple[int, int]:
    value = 0
    shift = 0
    pos = offset
    while True:
        if pos >= len(buf):
            raise ValueError("Truncated CRX protobuf")
        byte = buf[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return value, pos
        shift += 7
        if shift > 35:
            raise ValueError("Invalid CRX protobuf varint")


def _parse_proto(buf: bytes) -> list[tuple[int, bytes | int]]:
    fields: list[tuple[int, bytes | int]] = []
    pos = 0
    while pos < len(buf):
        tag, pos = _read_varint(buf, pos)
        field = tag >> 3
        wire = tag & 7
        if wire == 0:
            value, pos = _read_varint(buf, pos)
            fields.append((field, value))
        elif wire == 2:
            length, pos = _read_varint(buf, pos)
            if pos + length > len(buf):
                raise ValueError("Truncated CRX protobuf field")
            fields.append((field, buf[pos : pos + length]))
            pos += length
        elif wire == 1:
            if pos + 8 > len(buf):
                raise ValueError("Truncated CRX protobuf field")
            pos += 8
        elif wire == 5:
            if pos + 4 > len(buf):
                raise ValueError("Truncated CRX protobuf field")
            pos += 4
        else:
            raise ValueError(f"Unsupported CRX protobuf wire type {wire}")
    return fields


def _parse_crx(buf: bytes) -> tuple[bytes, bytes]:
    if len(buf) < 16 or buf[:4] != b"Cr24":
        raise ValueError("Downloaded extension is not a CRX archive")
    version = struct.unpack_from("<I", buf, 4)[0]
    if version == 3:
        header_size = struct.unpack_from("<I", buf, 8)[0]
        zip_start = 12 + header_size
        if zip_start > len(buf):
            raise ValueError("Truncated CRX3 header")
        header = buf[12:zip_start]
        public_key: bytes | None = None
        for field, value in _parse_proto(header):
            if field not in (2, 3) or not isinstance(value, bytes):
                continue
            proof = dict(_parse_proto(value))
            candidate = proof.get(1)
            if isinstance(candidate, bytes) and _extension_id_from_public_key(candidate) == GOOGLE_DOCS_OFFLINE_ID:
                public_key = candidate
                break
        if public_key is None:
            raise ValueError("CRX does not contain the Google Docs Offline public key")
        return buf[zip_start:], public_key
    if version == 2:
        key_length, signature_length = struct.unpack_from("<II", buf, 8)
        zip_start = 16 + key_length + signature_length
        if zip_start > len(buf):
            raise ValueError("Truncated CRX2 header")
        public_key = buf[16 : 16 + key_length]
        if _extension_id_from_public_key(public_key) != GOOGLE_DOCS_OFFLINE_ID:
            raise ValueError("CRX does not contain the Google Docs Offline public key")
        return buf[zip_start:], public_key
    raise ValueError(f"Unsupported CRX version {version}")


def _is_extension_dir(directory: Path) -> bool:
    try:
        manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        key = manifest.get("key")
        if not isinstance(key, str):
            return False
        public_key = base64.b64decode(key)
        if _extension_id_from_public_key(public_key) != GOOGLE_DOCS_OFFLINE_ID:
            return False
        return (directory / "page_embed_script.js").is_file()
    except (OSError, ValueError, TypeError):
        return False


def _download_crx(chrome_version: str) -> bytes:
    request = urllib.request.Request(
        _crx_url(chrome_version),
        headers={"User-Agent": "Mozilla/5.0", "Accept": "application/x-chrome-extension,*/*"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def _install_downloaded_extension(cache_root: Path, chrome_version: str) -> None:
    parent = cache_root.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=".download-", dir=parent))
    try:
        zip_bytes, public_key = _parse_crx(_download_crx(chrome_version))
        zip_path = tmp / "extension.zip"
        ext_dir = tmp / "ext"
        zip_path.write_bytes(zip_bytes)
        from .download import _extract_zip

        _extract_zip(zip_path, ext_dir)
        zip_path.unlink(missing_ok=True)
        manifest_path = ext_dir / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["key"] = base64.b64encode(public_key).decode("ascii")
        manifest_path.write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
        if not _is_extension_dir(ext_dir):
            raise RuntimeError("Downloaded extension manifest is invalid")
        try:
            os.replace(ext_dir, cache_root)
        except OSError:
            if _is_extension_dir(cache_root):
                return
            shutil.rmtree(cache_root, ignore_errors=True)
            os.replace(ext_dir, cache_root)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def google_docs_offline_dir(cache_dir: str | os.PathLike[str] | None = None) -> Path:
    return get_cache_dir(cache_dir) / "extensions" / "google-docs-offline"


def ensure_google_docs_offline(
    *,
    cache_dir: str | os.PathLike[str] | None = None,
    chrome_version: str | None = None,
) -> str:
    """Ensure Google Docs Offline is downloaded and unpacked in the persistent
    ``.sunbrowser/extensions`` cache. Returns the directory ready for
    ``--load-extension``."""
    cache_root = google_docs_offline_dir(cache_dir)
    if _is_extension_dir(cache_root):
        return str(cache_root.resolve())
    try:
        _install_downloaded_extension(cache_root, chrome_version or "158.0.0.0")
        if _is_extension_dir(cache_root):
            return str(cache_root.resolve())
        raise RuntimeError("downloaded extension manifest is invalid")
    except Exception as exc:  # noqa: BLE001 - re-raised with disable hint
        raise RuntimeError(
            f"Failed to prepare the default Google Docs Offline extension: {exc}. "
            "Pass google_docs_offline=False to launch without it."
        ) from exc
