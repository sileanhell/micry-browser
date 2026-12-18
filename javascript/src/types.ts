/**
 * Shared types for micrybrowser (SunBrowser wrapper).
 */

import type { BrowserContextOptions } from "playwright-core";
import type { HumanConfig, HumanPreset } from "./human/config.js";
import type { PlatformKey } from "./config.js";

export interface ProxyObject {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

export type ProxyOption = string | ProxyObject;

export interface ClientHints {
  platform?: string;
  platformVersion?: string;
  architecture?: string;
  model?: string;
  mobile?: boolean;
  wow64?: boolean;
  uaFullVersion?: string;
  bitness?: string;
}

/** GPU reported through WebGL (UNMASKED_VENDOR/RENDERER_WEBGL) and WebGPU adapter info. */
export interface WebGLGpu {
  vendor: string;
  renderer: string;
  adapter?: { vendor: string; architecture: string };
}

export interface SunBrowserFingerprint {
  /** Base64url seed used by SunBrowser for canvas/WebGL/audio. Random when omitted. */
  userId?: string;
  /** Screen resolution in CSS pixels. */
  screen?: [number, number] | { width: number; height: number };
  /** navigator.platform value, e.g. "Win32", "Linux x86_64". */
  platform?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  /**
   * SunBrowser canvas noise seed. By default a random mark is generated per
   * profile or launch (persistent profiles store it across runs); an explicit
   * value or userId keeps a custom profile consistent. Empty string disables
   * the canvas mark, leaving the host canvas fingerprint.
   */
  canvasMark?: string;
  webglMark?: string;
  audioFp?: number;
  clientRectFp?: number;
  /** Path to a SunBrowser WebGL config file. Takes precedence over `webgl`. */
  webglFp?: string;
  /**
   * GPU to report. Default: a common real GPU of the platform, chosen by `userId`,
   * so GPU-less hosts (servers, CI, VMs) don't expose a software renderer.
   * "native" reports the host GPU.
   */
  webgl?: WebGLGpu | "native";
  /** Chrome client hints metadata. Derived from the platform/version when omitted. */
  clientHints?: ClientHints;
  /** Extra SunBrowser static config fields (fonts, media devices, mac address, ...). */
  staticConfig?: Record<string, unknown>;
  /** Extra SunBrowser extended-parameters fields. */
  extendedParams?: Record<string, unknown>;
  /** SunBrowser static config: AutomationControlled. Omit to keep the native `navigator.webdriver === false`. */
  automationControlled?: boolean;
  disableJsDebugger?: boolean;
  disableSavePassword?: boolean;
  doNotTrack?: boolean;
  /**
   * WebRTC (default: "disabled"). "native" keeps the host's WebRTC; an address
   * spoofs WebRTC candidates.
   */
  webrtc?: "disabled" | "native" | { address: string; localAddress?: string; allowScanPorts?: string };
  geolocation?: { latitude: number; longitude: number; accuracy?: number };
  /** Raw path to a cookies file for SunBrowser. */
  cookiesFile?: string;
  /** Raw path to a custom icon for SunBrowser. */
  customIcon?: string;
}

export interface LaunchOptions {
  /** Run in headless mode (default: true). */
  headless?: boolean;
  /**
   * Proxy URL string or Playwright-style proxy object: http, https, socks4(a),
   * socks5(h). Proxies with credentials go through a local SOCKS5 relay, so the
   * browser itself connects to 127.0.0.1 without credentials.
   */
  proxy?: ProxyOption;
  /** Additional Chromium/SunBrowser CLI arguments. */
  args?: string[];
  /** Extra Chrome extension paths to load alongside the default Google Docs Offline extension. */
  extensionPaths?: string[];
  /**
   * Download and load the Google Docs Offline extension (default: true). When
   * the Chrome Web Store is unreachable, the browser launches without it and a
   * warning is emitted. Set false to skip it.
   */
  googleDocsOffline?: boolean;
  /**
   * Apply the SunBrowser fingerprint (default: true). false launches SunBrowser
   * with the host's fingerprint; fingerprint options (`fingerprint`, `screen`,
   * `platform`, `hardwareConcurrency`, `deviceMemory`, `webrtc`, `geolocation`,
   * `clientHints`) are then rejected.
   */
  stealthArgs?: boolean;
  /** IANA timezone, e.g. "America/New_York". */
  timezone?: string;
  /** BCP 47 locale, e.g. "en-US". */
  locale?: string;
  /** navigator.languages / Accept-Language, e.g. ["en-US", "en"]. */
  languages?: string[];
  /** Custom User-Agent string. */
  userAgent?: string;
  /** Auto-detect timezone/locale from proxy IP. */
  geoip?: boolean;
  /** Enable human-like mouse, keyboard, and scroll behavior. */
  humanize?: boolean;
  humanPreset?: HumanPreset;
  humanConfig?: Partial<HumanConfig>;
  /** Override cache directory. */
  cacheDir?: string;
  /** SunBrowser fingerprint settings. */
  fingerprint?: SunBrowserFingerprint;
  /** Convenience aliases for common fingerprint fields. */
  screen?: SunBrowserFingerprint["screen"];
  platform?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  webrtc?: SunBrowserFingerprint["webrtc"];
  geolocation?: SunBrowserFingerprint["geolocation"];
  clientHints?: ClientHints;
  /**
   * Hide CDP console/debugger signals from the page (default: true).
   * Sets DISABLE_CONSOLE_OUT + REFUSE_JS_DEBUGGER for the browser process.
   */
  cdpMask?: boolean;
  /** Explicit SunBrowser StartTime (unix seconds). Defaults to now. */
  startTime?: number;
  /** Raw options passed directly to Playwright's launch(). */
  launchOptions?: Record<string, unknown>;
}

export interface LaunchContextOptions extends LaunchOptions {
  colorScheme?: "light" | "dark" | "no-preference";
  /** Extra options forwarded to browser.newContext(). */
  contextOptions?: BrowserContextOptions;
}

export interface LaunchPersistentContextOptions extends LaunchContextOptions {
  /** Path to user data directory for persistent profile. */
  userDataDir: string;
}

export interface BinaryInfo {
  /** Chrome version when known, otherwise the kernel major. */
  version: string;
  kernel: string;
  release: string;
  platform: string;
  binaryPath: string;
  installed: boolean;
  /** Directory the build is installed in. */
  installDir: string;
  downloadUrl: string;
}

export interface ManifestPlatformEntry {
  kernel: string;
  release: string;
  url: string;
  md5: string;
  /** Missing only in release candidates under test. */
  chrome_version?: string;
}

export interface Manifest {
  platforms: Record<PlatformKey, ManifestPlatformEntry>;
}
