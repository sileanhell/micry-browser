"""Google Docs Offline extension downloaded from the Chrome Web Store.

The CRX3 is downloaded from the official update endpoint and its RSA signature
is checked against the extension's own public key (the key whose hash is the
extension ID ``ghbmnnjooekpmoecnnnilnnbdlolhkhi``), so Chrome assigns the real
ID. It is extracted and cached per Chrome major version under
``.sunbrowser/extensions/``.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import shutil
import struct
import tempfile
import urllib.parse
import urllib.request
import warnings
from pathlib import Path

from .config import get_cache_dir

GOOGLE_DOCS_OFFLINE_ID = "ghbmnnjooekpmoecnnnilnnbdlolhkhi"

# Chromium signs CRX3 data as: context string with its NUL, le32 size of the
# signed header data, the signed header data, then the archive.
_CRX3_SIGNATURE_CONTEXT = b"CRX3 SignedData\x00"
_CRX3_SIGNED_HEADER_DATA = 10000
_CRX3_SHA256_WITH_RSA = 2
_RSA_ENCRYPTION_OID = bytes.fromhex("2a864886f70d010101")
_SHA256_DIGEST_INFO = bytes.fromhex("3031300d060960864801650304020105000420")


def _extension_id_from_hash(digest: bytes) -> str:
    return "".join(chr(ord("a") + int(ch, 16)) for ch in digest[:16].hex())


def _extension_id_from_public_key(public_key: bytes) -> str:
    return _extension_id_from_hash(hashlib.sha256(public_key).digest())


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
            fields.append((field, bytes(buf[pos : pos + length])))
            pos += length
        elif wire in (1, 5):
            pos += 8 if wire == 1 else 4
            if pos > len(buf):
                raise ValueError("Truncated CRX protobuf field")
        else:
            raise ValueError(f"Unsupported CRX protobuf wire type {wire}")
    return fields


def _bytes_field(fields: list[tuple[int, bytes | int]], number: int) -> bytes | None:
    for field, value in fields:
        if field == number and isinstance(value, bytes):
            return value
    return None


def _der_read(buf: bytes, pos: int, tag: int) -> tuple[bytes, int]:
    """Return (content, next position) of the DER element with ``tag`` at ``pos``."""
    if pos + 2 > len(buf) or buf[pos] != tag:
        raise ValueError("Invalid DER public key")
    length = buf[pos + 1]
    pos += 2
    if length & 0x80:
        count = length & 0x7F
        if not 0 < count <= 4 or pos + count > len(buf):
            raise ValueError("Invalid DER public key")
        length = int.from_bytes(buf[pos : pos + count], "big")
        pos += count
    if pos + length > len(buf):
        raise ValueError("Invalid DER public key")
    return buf[pos : pos + length], pos + length


def _rsa_sha256_verify(spki: bytes, signature: bytes, digest: bytes) -> bool:
    """RSASSA-PKCS1-v1_5 SHA-256 verification against a DER SubjectPublicKeyInfo."""
    body, _ = _der_read(spki, 0, 0x30)
    algorithm, pos = _der_read(body, 0, 0x30)
    oid, _ = _der_read(algorithm, 0, 0x06)
    if oid != _RSA_ENCRYPTION_OID:
        raise ValueError("CRX public key is not RSA")
    bits, _ = _der_read(body, pos, 0x03)
    if not bits or bits[0] != 0:
        raise ValueError("Invalid DER public key")
    rsa_key, _ = _der_read(bits[1:], 0, 0x30)
    modulus, pos = _der_read(rsa_key, 0, 0x02)
    exponent, _ = _der_read(rsa_key, pos, 0x02)
    n = int.from_bytes(modulus, "big")
    e = int.from_bytes(exponent, "big")
    size = (n.bit_length() + 7) // 8
    padding = size - 3 - len(_SHA256_DIGEST_INFO) - len(digest)
    s = int.from_bytes(signature, "big")
    if len(signature) != size or padding < 8 or s >= n:
        return False
    expected = b"\x00\x01" + b"\xff" * padding + b"\x00" + _SHA256_DIGEST_INFO + digest
    return hmac.compare_digest(pow(s, e, n).to_bytes(size, "big"), expected)


def _parse_crx(buf: bytes) -> tuple[memoryview, bytes]:
    """Return (archive, public key) of a CRX3 signed by the Google Docs Offline key."""
    if len(buf) < 12 or buf[:4] != b"Cr24":
        raise ValueError("Downloaded extension is not a CRX archive")
    version, header_size = struct.unpack_from("<II", buf, 4)
    if version != 3:
        raise ValueError(f"Unsupported CRX version {version}")
    zip_start = 12 + header_size
    if zip_start > len(buf):
        raise ValueError("Truncated CRX3 header")
    header = _parse_proto(buf[12:zip_start])
    signed_header_data = _bytes_field(header, _CRX3_SIGNED_HEADER_DATA)
    crx_id = _bytes_field(_parse_proto(signed_header_data), 1) if signed_header_data else None
    if signed_header_data is None or crx_id is None or _extension_id_from_hash(crx_id) != GOOGLE_DOCS_OFFLINE_ID:
        raise ValueError("CRX is not the Google Docs Offline extension")
    archive = memoryview(buf)[zip_start:]
    signed = hashlib.sha256(_CRX3_SIGNATURE_CONTEXT)
    signed.update(struct.pack("<I", len(signed_header_data)))
    signed.update(signed_header_data)
    signed.update(archive)
    for field, value in header:
        if field != _CRX3_SHA256_WITH_RSA or not isinstance(value, bytes):
            continue
        proof = _parse_proto(value)
        public_key = _bytes_field(proof, 1)
        signature = _bytes_field(proof, 2)
        if public_key is None or signature is None or _extension_id_from_public_key(public_key) != GOOGLE_DOCS_OFFLINE_ID:
            continue
        if not _rsa_sha256_verify(public_key, signature, signed.digest()):
            raise ValueError("CRX signature verification failed")
        return archive, public_key
    raise ValueError("CRX is not signed by the Google Docs Offline key")


def _is_extension_dir(directory: Path) -> bool:
    try:
        key = json.loads((directory / "manifest.json").read_text(encoding="utf-8")).get("key")
        return isinstance(key, str) and _extension_id_from_public_key(base64.b64decode(key)) == GOOGLE_DOCS_OFFLINE_ID
    except (OSError, ValueError, TypeError, AttributeError):
        return False


def _download_crx(chrome_version: str) -> bytes:
    request = urllib.request.Request(
        "https://clients2.google.com/service/update2/crx"
        f"?response=redirect&prodversion={urllib.parse.quote(chrome_version)}"
        f"&acceptformat=crx3&x=id%3D{GOOGLE_DOCS_OFFLINE_ID}%26uc",
        headers={"User-Agent": "Mozilla/5.0", "Accept": "application/x-chrome-extension,*/*"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def _install_extension(cache_root: Path, chrome_version: str) -> None:
    from .download import _extract_zip

    parent = cache_root.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=".download-", dir=parent))
    try:
        archive, public_key = _parse_crx(_download_crx(chrome_version))
        zip_path = tmp / "extension.zip"
        ext_dir = tmp / "ext"
        zip_path.write_bytes(archive)
        _extract_zip(zip_path, ext_dir)

        # Unpacked extensions get their ID from manifest.key.
        manifest_path = ext_dir / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["key"] = base64.b64encode(public_key).decode("ascii")
        manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

        try:
            os.replace(ext_dir, cache_root)
        except OSError:
            # Another launch installed it first; a broken leftover is replaced.
            if _is_extension_dir(cache_root):
                return
            shutil.rmtree(cache_root, ignore_errors=True)
            os.replace(ext_dir, cache_root)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def google_docs_offline_dir(chrome_version: str, cache_dir: str | os.PathLike[str] | None = None) -> Path:
    return get_cache_dir(cache_dir) / "extensions" / "google-docs-offline" / chrome_version.split(".")[0]


def prepare_google_docs_offline(
    chrome_version: str,
    cache_dir: str | os.PathLike[str] | None = None,
) -> str | None:
    """Return the unpacked Google Docs Offline directory for ``--load-extension``,
    downloading it into the ``.sunbrowser/extensions`` cache on first use.

    The extension is optional: when it cannot be prepared (no access to Google,
    for example), a warning is emitted and ``None`` is returned so the browser
    launches without it."""
    cache_root = google_docs_offline_dir(chrome_version, cache_dir)
    try:
        if not _is_extension_dir(cache_root):
            _install_extension(cache_root, chrome_version)
        return str(cache_root.resolve())
    except Exception as exc:  # noqa: BLE001 - the extension is optional
        warnings.warn(
            f"Google Docs Offline extension unavailable ({exc}); launching without it. "
            "Pass google_docs_offline=False to skip it.",
            RuntimeWarning,
            stacklevel=2,
        )
        return None
