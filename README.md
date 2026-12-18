# micrybrowser

Stealth browser wrapper around **AdsPower SunBrowser** for **Playwright** (Python + JavaScript). Every package release pins the SunBrowser builds it was tested with: the manifest is compiled into the package (`javascript/src/manifest.json`, `python/micrybrowser/_manifest.py`), so bundlers and single-file executables carry it too, and the library downloads the binary from it at runtime. A newer SunBrowser therefore arrives only with a new package version.

Supported platforms: Windows and Linux (macOS is not supported).

| Platform key | AdsPower system | Runner binary |
|---|---|---|
| `windows-x64` | `x64` | `SunBrowser.exe` |
| `windows-x86` | `x86` | `SunBrowser.exe` |
| `linux-x64` | `linux_x64` | `SunBrowser` |

## How it works

1. The bundled `manifest.json` holds the tested SunBrowser `kernel`, `release`, `url`, `md5`, and `chrome_version` per platform. No network request is needed to pick the build.
2. On first launch the library downloads the matching zip (resuming after a dropped connection, aborting after 60 s without data), verifies its MD5, extracts it into `.sunbrowser/browsers/<platform>/<kernel>-<release>/` next to the program, and deletes the zip. "Next to the program" is the directory of the entry script (`node bot.js`, `python bot.py`) or, for compiled apps (`bun build --compile`, Node SEA, PyInstaller, Nuitka), of the executable; REPLs, `-c`/`-e`, and tools launched from `node_modules` or the Python installation (`npx`, `python -m pytest`) use the working directory. Parallel first launches (from JS and Python alike) sharing that directory wait for one download. Builds no launch used for 30 days are removed when a newer one is installed.
3. Every launch starts `SunBrowser` with its anti-detect configuration:
   - `--protected-disable-safe-open` / `--protected-starttime` (startup guard required by the binary);
   - `--extended-parameters=<SunBrowser custom base64 JSON>` plus `StaticConfig` / `DynamicConfig` files;
   - `--protected-userid`, `--protected-screensize`, `--protected-platform`, `--protected-hardwareconcurrency`, `--protected-devicememory`, `--protected-canvasmark`, `--protected-webglmark`, `--protected-audiofp`, `--protected-clientrectfp` (the protected switches SunBrowser actually applies);
   - a normal Chrome User-Agent and matching `UserAgentMetadata` client hints;
   - `--disable-features=...` without `MediaRouter` (Playwright's defaults disable it, which Fingerprint's bot detection flags);
   - `Runtime.setMaxCallStackSizeToCapture(0)` after every `Runtime.enable` Playwright sends: Playwright's Runtime domain makes V8 record a 200-frame stack for every `Error`, a depth-dependent timing slope that `deviceandbrowserinfo.com` flags as `hasInconsistentTimingResolution` (JS: patched in-process; Python: a preload passed to the Playwright driver through `NODE_OPTIONS`);
   - no page init scripts: `navigator` stays the native object (`navigator.webdriver === false`, `'webdriver' in navigator === true`, as in stock Chrome), because replacing it is itself detectable (Google flags it);
   - `DISABLE_CONSOLE_OUT=true` + `REFUSE_JS_DEBUGGER=true` (SunBrowser's CDP mask, enabled by default via `cdpMask`).

SunBrowser-specific features exposed by the wrappers (not present in CloakBrowser):

- `fingerprint` object: `userId`, `screen`, `platform`, `hardwareConcurrency`, `deviceMemory`, `vendor`, `canvasMark`, `webglMark`, `audioFp`, `clientRectFp`, `webgl`, `webglFp`, `clientHints`, `staticConfig`, `extendedParams`, `automationControlled`, `disableJsDebugger`, `disableSavePassword`, `disableBackgroundMode`, `doNotTrack`, `webrtc`, `geolocation`, `extensions`, `cookiesFile`, `customIcon`;
- reported GPU (`webgl`): by default every profile reports a common real GPU of its platform (WebGL vendor/renderer, WebGPU adapter info, WebGL size limits), chosen by `userId` and kept in persistent profiles. Hosts without a GPU (servers, CI, VMs) therefore show a normal GPU instead of SwiftShader, llvmpipe or Microsoft Basic Render Driver; without a GPU, rendering still runs on the CPU. Pass `{ vendor, renderer, adapter? }` for a specific GPU, `"native"` to report the host GPU, or `webglFp` for a full SunBrowser WebGL config file;
- `cdpMask` (hides CDP console/debugger signals; keeps Turnstile passing);
- WebRTC disable / address spoofing, geolocation spoofing, client-hints metadata, Chrome font/media-device config via `staticConfig`;
- persistent profiles store the full SunBrowser identity in `<userDataDir>/.micrybrowser-profile.json` (not just a seed), so canvas/WebGL/audio/screen/hardware stay stable across runs.

`humanize` is ported from CloakBrowser's MIT-licensed behavioral engine (Bézier mouse, per-character typing, human scroll), with attribution in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

## JavaScript (Bun)

The repository uses [Bun](https://bun.sh) for installs, builds and tests. The published package uses only `node:` APIs, so it also runs on Node.js >= 20.

```bash
cd javascript
bun install
bun run build
```

```js
import { launch } from "micrybrowser";

const browser = await launch({
  headless: true,
  locale: "en-US",
  timezone: "America/New_York",
  humanize: true,
  fingerprint: {
    screen: [1920, 1080],
    platform: "Win32",
    hardwareConcurrency: 8,
    deviceMemory: 8,
    canvasMark: "seed-a",
  },
});
const page = await browser.newPage();
await page.goto("https://example.com");
await browser.close();
```

Convenience context/persistent helpers:

```js
import { launchContext, launchPersistentContext } from "micrybrowser";

const ctx = await launchContext({ proxy: "http://user:pass@host:8080", geoip: true });
const pctx = await launchPersistentContext({ userDataDir: "./profile", headless: false });
```

Binary management:

```js
import { ensureBinary, binaryInfo, clearCache } from "micrybrowser";

console.log(await binaryInfo());
await ensureBinary();
await clearCache();
```

The Chromium sandbox is on for Windows and off on Linux (root, containers and restricted user namespaces break it). Override with `launchOptions: { chromiumSandbox }` (JS) or `chromium_sandbox=` (Python).

Proxy notes: HTTP(S) proxies use Playwright's proxy option; SOCKS5 proxies (including `socks5://user:pass@host:port`) are passed to SunBrowser as `--proxy-server=socks5://host:port` with `ProxyUser` / `ProxyPassword` in the extended parameters, because Chromium/Playwright cannot pass SOCKS5 credentials natively. SOCKS5 credentials therefore need the stealth arguments: with `stealthArgs: false` / `stealth_args=False` a SOCKS5 proxy with credentials is rejected. `geoip: true` also works through SOCKS5 (custom SOCKS5 HTTP lookup). Verified end-to-end with a SOCKS5 proxy: traffic exits via the proxy IP (South Africa), timezone `Africa/Johannesburg`, locale `en-ZA`, reCAPTCHA v3 `0.9`, Cloudflare Turnstile PASS.

Environment overrides: `MICRYBROWSER_MANIFEST_PATH` / `MICRYBROWSER_MANIFEST_URL` (use another manifest instead of the bundled one; same as the `manifestPath` / `manifestUrl` options), `MICRYBROWSER_CACHE_DIR` (download directory instead of `.sunbrowser/` next to the program; same as the `cacheDir` option), `MICRYBROWSER_BINARY_PATH`, `MICRYBROWSER_VERSION` (kernel / release / chrome version; must match the manifest entry), `MICRYBROWSER_PLATFORM` (forces a manifest platform key; used by CI to test `windows-x86` on x64 runners).

## Python

```bash
cd python
pip install -e .
```

```python
from micrybrowser import launch

browser = launch(
    headless=True,
    locale="en-US",
    timezone="America/New_York",
    humanize=True,
    fingerprint={
        "screen": [1920, 1080],
        "platform": "Win32",
        "hardware_concurrency": 8,
        "device_memory": 8,
        "canvas_mark": "seed-a",
    },
)
page = browser.new_page()
page.goto("https://example.com")
browser.close()
```

Also available: `launch_async`, `launch_context`, `launch_context_async`, `launch_persistent_context`, `launch_persistent_context_async`, `build_launch_options`, `humanize_browser`, `humanize_browser_async`, `ensure_binary`, `binary_info`, `clear_cache`.

## manifest.json

Both packages carry the same manifest (`javascript/src/manifest.json`, `python/micrybrowser/_manifest.py`) and the same version (`javascript/package.json` + `javascript/src/version.ts`, `python/micrybrowser/_version.py`); `python scripts/release.py check` verifies it.

```json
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
      "url": "https://version-v2.adspower.net/.../SunBrowser-64-158-20261124.zip",
      "md5": "3c4edf2cecc90ac0b496676dfab74bd4",
      "size": "257.84MB",
      "notes": "Added Chrome 158 kernel",
      "chrome_version": "158.0.8127.37"
    }
  }
}
```

`scripts/discover_sunbrowser.py` lists the newest builds from AdsPower's API. `scripts/release.py` plans a release from them, writes the tested manifest and version into both packages (`apply`), and sets the version for a manual release (`set-version X.Y.Z`).

## Tests

Unit tests (no browser):

```bash
cd javascript && bun test ./tests/unit.ts
cd python && python -m pytest -q
```

Detection suites launch the real SunBrowser binary and check:

- **Local**: UA (no `HeadlessChrome`), native `navigator.webdriver === false` (`'webdriver' in navigator === true`, as in stock Chrome), `window.chrome`, plugins/mimeTypes, languages, platform/hardware/memory, screen/window coherence, timezone, client hints, WebGL (no SwiftShader), canvas stability, audio stability, request headers, humanized click/fill (trusted mouse/key events), `press` on a button, `fill` across `history.replaceState` and with a tab character, canvas change with `userId`/`CanvasMark`.
- **Sites**: `browserscan.net/bot-detection` (Normal), `bot.sannysoft.com` (no failed rows), `deviceandbrowserinfo.com/are_you_a_bot` (all signals false, `isBot: false`), `bot-detector.rebrowser.net` (popup blocking, IPC flooding protection, storage partitioning, viewport, worker consistency, native tampering and the other automation tests pass; `runtimeEnableLeak` is a known red: Playwright needs CDP `Runtime.enable`), FingerprintJS BotD (`bot: false`), CreepJS (0% headless, 0% stealth), and non-blocking diagnostics for `demo.fingerprint.com/web-scraping` (200) and `fingerprint-scan.com` (bot score < 50), kept soft to avoid third-party rate-limit flakiness.
- **Captchas**: reCAPTCHA v3 demo (score >= 0.7; observed 0.9) and Cloudflare Turnstile on `peak.fo/demo/cloudflare-turnstile` (managed checkbox solved with humanized mouse movement).

```bash
cd javascript && bun tests/detection.ts --output result-js.json
cd python && python tests/detection_test.py --output result-py.json
```

Use `--quick` to run only local checks.

## GitHub Actions

- **`.github/workflows/release.yml`**: runs daily at 03:17 UTC, on every push to `main`, and on demand.
  1. Discovers the newest SunBrowser build per platform and compares it with the bundled manifest.
  2. If a platform got a newer build, or the current package version is not yet on npm/PyPI, runs the unit tests and the full JS + Python detection suites on all 3 platforms.
  3. On success: writes the tested manifest (with the observed `chrome_version`) into both packages, bumps the patch version, commits to `main`, tags `vX.Y.Z`, and publishes to npm and PyPI through trusted publishing (OIDC) for `release.yml`; no registry tokens are stored in the repository.
  4. On failure: opens a `release-blocked` issue (or comments on the open one). Scheduled runs pause while it is open. Push a fix to `main` (or run the workflow manually); a run that passes publishes the release and closes the issue.

  To release code changes without a new SunBrowser, run `python scripts/release.py set-version X.Y.Z` and push.
- **`.github/workflows/ci.yml`**: unit tests, manifest/version consistency check, and quick local detection smoke on all 3 platforms for pushes and PRs.

## Known limitations

- WebRTC is disabled by default; pass `fingerprint.webrtc: { address, localAddress }` to spoof it instead.
- Playwright defaults are overridden (MediaRouter enabled, timing quantized, `--enable-automation` dropped so `navigator.webdriver` is the native `false`) for the tested detectors; no stealth browser is guaranteed undetected everywhere, especially with poor proxy IP reputation.
- SunBrowser is downloaded from AdsPower's official URLs and is not bundled in the packages.
