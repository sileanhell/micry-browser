#!/usr/bin/env python3
"""Discover the latest SunBrowser build for every platform AdsPower publishes.

Reads AdsPower's public kernel list API and maps each SunBrowser system to the
platform keys used by micrybrowser and manifest.json.

Usage:
    python scripts/discover_sunbrowser.py [--output candidate.json]
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

API_URL = "https://api-global.adspower.net/client/sys-version/list"
API_VERSION = "130174"
TIMEOUT = 30

# manifest platform key -> AdsPower kernel list "system" value
PLATFORMS = {
    "windows-x64": "x64",
    "windows-x86": "x86",
    "linux-x64": "linux_x64",
}


def fetch_system(system: str, attempts: int = 3) -> list[dict]:
    query = urllib.parse.urlencode({"version": API_VERSION, "system": system})
    req = urllib.request.Request(
        f"{API_URL}?{query}",
        headers={"User-Agent": "micrybrowser-discover/1.0", "Accept": "application/json"},
    )
    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                payload = json.load(resp)
            break
        except (urllib.error.URLError, TimeoutError, ValueError):
            # A transient API failure must not block the release (and pause scheduled runs).
            if attempt == attempts - 1:
                raise
            time.sleep(5 * (attempt + 1))
    if payload.get("code") != 0:
        raise RuntimeError(f"AdsPower API error for {system}: {payload}")
    return list((payload.get("data") or {}).get("kernel") or [])


def latest_chrome_kernel(kernels: list[dict]) -> dict:
    chrome = [k for k in kernels if str(k.get("type", "")).lower() == "chrome"]
    if not chrome:
        raise RuntimeError("No Chrome/SunBrowser kernels in AdsPower response")
    # Latest = highest Chromium major, then newest release date.
    return max(chrome, key=lambda k: (int(k.get("kernel", 0)), int(k.get("version", 0))))


def discover() -> dict:
    platforms: dict[str, dict] = {}
    for platform_key, system in PLATFORMS.items():
        kernels = fetch_system(system)
        item = latest_chrome_kernel(kernels)
        platforms[platform_key] = {
            "platform": platform_key,
            "system": system,
            "kernel": str(item["kernel"]),
            "release": str(item["version"]),
            "url": item["download_url"],
            "md5": str(item["file_md5"]).lower(),
            "size": item.get("size", ""),
            "notes": (item.get("release") or {}).get("en", ""),
        }
    return {
        "schema": 1,
        "source": API_URL,
        "updated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "platforms": platforms,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", "-o", help="Write JSON here instead of stdout")
    args = parser.parse_args(argv)
    data = discover()
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    if args.output:
        with open(args.output, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
