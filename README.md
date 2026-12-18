# micrybrowser

Stealth Playwright wrapper around **AdsPower SunBrowser** for JavaScript and Python. SunBrowser is downloaded automatically on first launch (Windows x64, Linux x64).

By default the fingerprint is random on every launch. Pass `fingerprint.userId` (or explicit marks), or use a persistent profile, to keep it stable between launches.

## JavaScript

```bash
npm install micrybrowser
# or
bun add micrybrowser
```

```js
import { launch } from "micrybrowser";

// Minimal working example: default options, random fingerprint per launch.
const browser = await launch();

// Optional launch parameters (all omitted in the minimal example):
// const browser = await launch({
//   headless: true,                 // headless mode
//   proxy: "socks5://user:pass@host:1080", // http, https, socks4(a), socks5(h); credentials go through a local relay
//   geoip: true,                    // timezone and locale from proxy IP
//   locale: "en-US",                // language
//   timezone: "America/New_York",   // timezone
//   languages: ["en-US", "en"],     // Accept-Language
//   userAgent: "Custom UA",         // custom User-Agent
//   humanize: true,                 // human-like mouse, keyboard, scroll
//   cdpMask: true,                  // hide CDP console/debugger signals
//   googleDocsOffline: true,        // Google Docs Offline extension (skipped with a warning if the download fails)
//   stealthArgs: true,              // SunBrowser fingerprint; false = host fingerprint, fingerprint options rejected
//   args: [],                       // extra Chromium args
//   fingerprint: {                  // random when omitted
//     userId: "seed",               // seed for canvas/webgl/audio; set it to keep the fingerprint stable
//     screen: [1920, 1080],         // screen resolution
//     platform: "Win32",            // navigator.platform
//     hardwareConcurrency: 8,       // CPU cores
//     deviceMemory: 8,              // RAM, GB
//     canvasMark: "seed-a",         // canvas noise ("" disables)
//     webgl: "native",              // GPU: { vendor, renderer } or "native"
//     webrtc: "disabled",           // default; "native" or { address, localAddress }
//     geolocation: { latitude: 0, longitude: 0, accuracy: 10 },
//   },
// });
// For a stable fingerprint across launches:
// await launchPersistentContext({ userDataDir: "./profile" });

const page = await browser.newPage();
await page.goto("https://example.com");
await browser.close();
```

Other exports: `launchContext`, `launchPersistentContext`, `ensureBinary`, `binaryInfo`, `clearCache`.

## Python

```bash
pip install micrybrowser
```

```python
from micrybrowser import launch

# Minimal working example: default options, random fingerprint per launch.
browser = launch()

# Optional launch parameters (all omitted in the minimal example):
# browser = launch(
#     headless=True,                    # headless mode
#     proxy="socks5://user:pass@host:1080",  # http, https, socks4(a), socks5(h); credentials go through a local relay
#     geoip=True,                       # timezone and locale from proxy IP
#     locale="en-US",                   # language
#     timezone="America/New_York",      # timezone
#     languages=["en-US", "en"],        # Accept-Language
#     user_agent="Custom UA",           # custom User-Agent
#     humanize=True,                    # human-like mouse, keyboard, scroll
#     cdp_mask=True,                    # hide CDP console/debugger signals
#     google_docs_offline=True,         # Google Docs Offline extension (skipped with a warning if the download fails)
#     stealth_args=True,                # SunBrowser fingerprint; False = host fingerprint, fingerprint options rejected
#     args=[],                          # extra Chromium args
#     fingerprint={                     # random when omitted
#         "user_id": "seed",            # seed for canvas/webgl/audio; set it to keep the fingerprint stable
#         "screen": [1920, 1080],       # screen resolution
#         "platform": "Win32",          # navigator.platform
#         "hardware_concurrency": 8,    # CPU cores
#         "device_memory": 8,           # RAM, GB
#         "canvas_mark": "seed-a",      # canvas noise ("" disables)
#         "webgl": "native",            # GPU: {"vendor", "renderer"} or "native"
#         "webrtc": "disabled",         # default; "native" or {"address", "local_address"}
#         "geolocation": {"latitude": 0, "longitude": 0, "accuracy": 10},
#     },
# )
# For a stable fingerprint across launches:
# launch_persistent_context("./profile")

page = browser.new_page()
page.goto("https://example.com")
browser.close()
```

Other exports: `launch_async`, `launch_context`, `launch_context_async`, `launch_persistent_context`, `launch_persistent_context_async`, `ensure_binary`, `binary_info`, `clear_cache`.
