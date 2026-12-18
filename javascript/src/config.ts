/**
 * Configuration, platform detection and paths for micrybrowser.
 */

import fs from "node:fs";
import path from "node:path";

import bundledManifest from "./manifest.json" with { type: "json" };
import type { Manifest } from "./types.js";

/**
 * SunBrowser builds this package release was tested with. Imported (not read from
 * disk) so bundlers and single-file executables (bun build --compile) carry it.
 */
export const BUNDLED_MANIFEST: Manifest = bundledManifest;
export const MANIFEST_TIMEOUT_MS = 15000;
/** Abort a download that receives no data for this long (the total time is unbounded). */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

// Playwright switches that page scripts can observe (bot-detector.rebrowser.net):
// --disable-popup-blocking lets a script open popups without a user gesture, and
// --disable-ipc-flooding-protection lets more than 200 history.replaceState() calls
// per 10 s through. Playwright's own evaluate() runs with a user gesture, so popups
// it opens are not blocked.
const DETECTABLE_DEFAULT_ARGS = ["--enable-automation", "--disable-popup-blocking", "--disable-ipc-flooding-protection"];

// Without a usable GPU (servers, VMs) Playwright's --enable-unsafe-swiftshader is the
// only way to get WebGL on Linux. Windows renders on WARP (Direct3D 11) instead,
// which matches the D3D11 GPUs the WebGL preset reports, so the switch (SwiftShader
// takes precedence over WARP) is dropped there.
export function ignoreDefaultArgs(platform: PlatformKey): string[] {
  return platform.startsWith("windows") ? [...DETECTABLE_DEFAULT_ARGS, "--enable-unsafe-swiftshader"] : [...DETECTABLE_DEFAULT_ARGS];
}

// Overrides Playwright's --disable-features list with the same set minus
// MediaRouter (Fingerprint's bot detection treats a disabled MediaRouter as a bot
// signal) and ThirdPartyStoragePartitioning (with partitioning off, a cross-site
// iframe can read first-party storage, which a page can test for).
export const SUNBROWSER_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync",
  "DestroyProfileOnBrowserClose",
  "HttpsUpgrades",
  "HttpsFirstBalancedModeAutoEnable",
  "LensOverlay",
  "PaintHolding",
  "SuppressFullscreenFromUnfocusedView",
  "AvoidCorsURLLoaderRestartOnRedirect",
  "TcpPortRandomizationWin",
  "OptimizationHints",
  "NetworkTimeServiceQuerying",
  "AimEnabled",
  "PreconnectToSearch",
  "msForceBrowserSignIn",
  "msEdgeUpdateLaunchServicesPreferredVersion",
].join(",");

// Playwright's --enable-features list. Chromium honours only the last
// --enable-features, so it is repeated in our args: features a caller enables
// are then merged into it instead of replacing it (see mergeArgs).
export function playwrightEnabledFeatures(): string {
  return [...(process.env.PLAYWRIGHT_LEGACY_SCREENSHOT ? [] : ["CDPScreenshotNewSurface"]), "SkipListAccountsWithoutGaiaCookies"].join(",");
}

export type PlatformKey = "windows-x64" | "windows-x86" | "linux-x64";

const PLATFORM_MAP: Record<string, PlatformKey> = {
  "win32-x64": "windows-x64",
  "win32-ia32": "windows-x86",
  "linux-x64": "linux-x64",
};

export function getPlatformKey(platform = process.platform, arch = process.arch): PlatformKey {
  const override = process.env.MICRYBROWSER_PLATFORM as PlatformKey | undefined;
  if (override && Object.values(PLATFORM_MAP).includes(override)) return override;
  const key = PLATFORM_MAP[`${platform}-${arch}`];
  if (!key) {
    throw new Error(
      `Unsupported platform: ${platform} ${arch}. Supported SunBrowser platforms: ` +
        Object.values(PLATFORM_MAP).join(", ")
    );
  }
  return key;
}

export function getManifestUrl(options?: { manifestUrl?: string }): string | undefined {
  return options?.manifestUrl || process.env.MICRYBROWSER_MANIFEST_URL || undefined;
}

export function getManifestPath(options?: { manifestPath?: string }): string | undefined {
  const value = options?.manifestPath || process.env.MICRYBROWSER_MANIFEST_PATH;
  return value || undefined;
}

// Runtimes whose own binary is process.execPath when a script runs (node app.js, bun app.ts).
const RUNTIME_BINARY = /^(node|nodejs|bun|deno)(\.exe)?$/i;
// Virtual paths of scripts embedded in single-file executables; their file system
// shims report them as existing. Bun: /$bunfs/… or B:\~BUN\…; pkg: /snapshot/… or C:\snapshot\….
const EMBEDDED_SCRIPT = /^(\/\$bunfs\/|[a-z]:[\\/]~BUN[\\/]|\/snapshot\/|[a-z]:[\\/]snapshot[\\/])/i;

/**
 * Directory of the program being run: the entry script, or the executable itself
 * for compiled single-file apps (bun build --compile, Node SEA, pkg). Tools started
 * from node_modules (npx, test runners) and REPL / -e sessions use the working
 * directory instead.
 */
export function getEntryDir(): string {
  const script = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  if (script && !EMBEDDED_SCRIPT.test(script) && fs.existsSync(script)) {
    return script.includes(`${path.sep}node_modules${path.sep}`) ? process.cwd() : path.dirname(script);
  }
  // The script is embedded in the binary or absent (REPL, -e).
  return RUNTIME_BINARY.test(path.basename(process.execPath)) ? process.cwd() : path.dirname(process.execPath);
}

/** SunBrowser downloads go to `.sunbrowser/` next to the program unless overridden. */
export function getCacheDir(options?: { cacheDir?: string }): string {
  return options?.cacheDir || process.env.MICRYBROWSER_CACHE_DIR || path.join(getEntryDir(), ".sunbrowser");
}

export function getBinaryDir(platform: PlatformKey, kernel: string, release: string, cacheDir?: string): string {
  return path.join(getCacheDir({ cacheDir }), "browsers", platform, `${kernel}-${release}`);
}

export function getDownloadCacheDir(cacheDir?: string): string {
  return path.join(getCacheDir({ cacheDir }), "downloads");
}

export function getExecutableRelativePath(platform: PlatformKey): string {
  return platform.startsWith("windows") ? "SunBrowser.exe" : "SunBrowser";
}

export function getExecutablePath(dir: string, platform: PlatformKey): string {
  return path.join(dir, getExecutableRelativePath(platform));
}

export function getLocalBinaryOverride(): string | undefined {
  return process.env.MICRYBROWSER_BINARY_PATH || undefined;
}

export function normalizeRequestedVersion(version?: string): string | undefined {
  const raw = version ?? process.env.MICRYBROWSER_VERSION;
  if (raw == null) return undefined;
  const value = raw.trim();
  return value || undefined;
}

export function readJsonFile<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
}
