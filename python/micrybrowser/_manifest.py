"""SunBrowser builds this package release was tested with. Written by scripts/release.py."""

import json

MANIFEST = json.loads(
    r"""
{
  "schema": 1,
  "source": "https://api-global.adspower.net/client/sys-version/list",
  "updated_at": "2026-12-21T10:51:26Z",
  "platforms": {
    "windows-x64": {
      "platform": "windows-x64",
      "system": "x64",
      "kernel": "158",
      "release": "20261221",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261221/SunBrowser-64-158-20261221.zip",
      "md5": "3a8083556c045ee30d06534052687b6e",
      "size": "257.88MB",
      "notes": "• Patched known security vulnerabilities.\n• Improved plugin, Canvas, OS, screen orientation, font, ClientRects, and geolocation fingerprints.\n• Fixed WebRTC UDP compatibility with certain SOCKS5 proxies.\n• Preserved cross-site attributes during cookie import and export.",
      "chrome_version": "158.0.8127.108"
    },
    "linux-x64": {
      "platform": "linux-x64",
      "system": "linux_x64",
      "kernel": "158",
      "release": "20261221",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261221/SunBrowser-linux-158-20261221.zip",
      "md5": "0d1a65fba73716fc8e0d65c6f34efb1c",
      "size": "280.5MB",
      "notes": "• Patched known security vulnerabilities.\n• Improved plugin, Canvas, OS, screen orientation, font, ClientRects, and geolocation fingerprints.\n• Fixed WebRTC UDP compatibility with certain SOCKS5 proxies.\n• Preserved cross-site attributes during cookie import and export.",
      "chrome_version": "158.0.8127.108"
    }
  }
}
"""
)
