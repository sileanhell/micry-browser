/**
 * micrybrowser — stealth wrapper around AdsPower SunBrowser for Playwright.
 */

export {
  launch,
  launchContext,
  launchPersistentContext,
  buildLaunchOptions,
  buildContextOptions,
  humanizeBrowser,
} from "./playwright.js";

export { BinaryVerificationError, ensureBinary, binaryInfo, clearCache, resolveBinary } from "./download.js";
export { getPlatformKey } from "./config.js";

export {
  customBase64Encode,
  customBase64Decode,
  buildUserAgent,
  buildAcceptLanguage,
  resolveLanguages,
  resolveFingerprint,
  randomUserId,
} from "./sunbrowser.js";

export { resolveGeoip } from "./geoip.js";

export type {
  LaunchOptions,
  LaunchContextOptions,
  LaunchPersistentContextOptions,
  BinaryInfo,
  ManifestPlatformEntry,
  ProxyObject,
  ProxyOption,
  SunBrowserFingerprint,
  ClientHints,
  WebGLGpu,
} from "./types.js";
export type { HumanConfig, HumanPreset } from "./human/config.js";
