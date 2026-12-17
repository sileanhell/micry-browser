# micrybrowser (JavaScript)

Stealth wrapper around AdsPower SunBrowser for Playwright. Each release bundles the `manifest.json` of the SunBrowser builds it was tested with and downloads the binary from it on first launch. Runs on Node.js and Bun.

```js
import { launch } from "micrybrowser";

const browser = await launch({
  headless: true,
  locale: "en-US",
  timezone: "America/New_York",
  humanize: true,
  fingerprint: { screen: [1920, 1080], hardwareConcurrency: 8, deviceMemory: 8 },
});
const page = await browser.newPage();
await page.goto("https://example.com");
await browser.close();
```

Also exports: `launchContext`, `launchPersistentContext`, `buildLaunchOptions`, `buildContextOptions`, `humanizeBrowser`, `ensureBinary`, `binaryInfo`, `clearCache`, `loadManifest`, `selectEntry`, `resolveBinary`, `customBase64Encode`, `customBase64Decode`, `buildUserAgent`, `buildAcceptLanguage`, `resolveLanguages`, `resolveFingerprint`, `resolveGeoip`.

Environment: `MICRYBROWSER_MANIFEST_URL`, `MICRYBROWSER_MANIFEST_PATH`, `MICRYBROWSER_CACHE_DIR`, `MICRYBROWSER_BINARY_PATH`, `MICRYBROWSER_VERSION`, `MICRYBROWSER_PLATFORM`.

See the repository README for full options and SunBrowser-specific fingerprint fields.
