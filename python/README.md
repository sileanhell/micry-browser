# micrybrowser (Python)

Stealth wrapper around AdsPower SunBrowser for Playwright. Each release bundles the `manifest.json` of the SunBrowser builds it was tested with and downloads the binary from it on first launch.

```python
from micrybrowser import launch

browser = launch(
    headless=True,
    locale="en-US",
    timezone="America/New_York",
    humanize=True,
    fingerprint={"screen": [1920, 1080], "hardware_concurrency": 8, "device_memory": 8},
)
page = browser.new_page()
page.goto("https://example.com")
browser.close()
```

Also exports: `launch_async`, `launch_context`, `launch_context_async`, `launch_persistent_context`, `launch_persistent_context_async`, `build_launch_options`, `build_context_kwargs`, `humanize_browser`, `humanize_browser_async`, `ensure_binary`, `binary_info`, `clear_cache`, `load_manifest`, `select_entry`, `resolve_binary`, `custom_base64_encode`, `custom_base64_decode`, `build_user_agent`, `build_accept_language`, `resolve_languages`, `resolve_fingerprint`.

Environment: `MICRYBROWSER_MANIFEST_URL`, `MICRYBROWSER_MANIFEST_PATH`, `MICRYBROWSER_CACHE_DIR`, `MICRYBROWSER_BINARY_PATH`, `MICRYBROWSER_VERSION`, `MICRYBROWSER_PLATFORM`.

See the repository README for full options and SunBrowser-specific fingerprint fields.
