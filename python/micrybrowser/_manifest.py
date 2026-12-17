"""SunBrowser builds this package release was tested with. Written by scripts/release.py."""

import json

MANIFEST = json.loads(
    r"""
{
  "schema": 1,
  "source": "https://api-global.adspower.net/client/sys-version/list",
  "updated_at": "2026-12-17T00:00:00Z",
  "platforms": {
    "windows-x64": {
      "platform": "windows-x64",
      "system": "x64",
      "kernel": "158",
      "release": "20261124",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261124/SunBrowser-64-158-20261124.zip",
      "md5": "3c4edf2cecc90ac0b496676dfab74bd4",
      "size": "257.84MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    },
    "windows-x86": {
      "platform": "windows-x86",
      "system": "x86",
      "kernel": "158",
      "release": "20261124",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261124/SunBrowser-32-158-20261124.zip",
      "md5": "0ed5ccf15b890d18301069366fd038b7",
      "size": "231.38MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    },
    "macos-x64": {
      "platform": "macos-x64",
      "system": "mac",
      "kernel": "158",
      "release": "20261124",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261124/SunBrowser-merge-158-20261124.zip",
      "md5": "956a7b8376803518065bc1d82a55fbce",
      "size": "379.26MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    },
    "macos-arm64": {
      "platform": "macos-arm64",
      "system": "arm64",
      "kernel": "158",
      "release": "20261124",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261124/SunBrowser-merge-158-20261124.zip",
      "md5": "956a7b8376803518065bc1d82a55fbce",
      "size": "379.26MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    },
    "linux-x64": {
      "platform": "linux-x64",
      "system": "linux_x64",
      "kernel": "158",
      "release": "20261125",
      "url": "https://version-v2.adspower.net/software/browsers/chrome/20261125/SunBrowser-linux-158-20261125.zip",
      "md5": "b8a3b3a811fdb7da0e636d81ee48b465",
      "size": "280.26MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    }
  }
}
"""
)
