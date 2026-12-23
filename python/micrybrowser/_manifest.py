"""SunBrowser builds this package release was tested with. Written by scripts/release.py."""

import json

MANIFEST = json.loads(
    r"""
{
  "schema": 1,
  "source": "https://api-global.adspower.net/client/sys-version/list",
  "updated_at": "2026-12-23T10:23:00Z",
  "platforms": {
    "windows-x64": {
      "platform": "windows-x64",
      "system": "x64",
      "kernel": "159",
      "release": "20261223",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261223/SunBrowser-64-159-20261223.zip",
      "md5": "608439e42466a16dc198c0372b61a3e0",
      "size": "258.77MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "159.0.8154.59"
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
