/**
 * SunBrowser launch arguments, fingerprint configuration and profile persistence.
 *
 * SunBrowser is AdsPower's anti-detect Chromium. It reads a custom-base64 JSON
 * blob via `--extended-parameters` and optionally a static/dynamic config file.
 * `--protected-starttime=<unix>` (or `--protected-disable-safe-open`) is
 * required by the binary's startup guard.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SUNBROWSER_DISABLED_FEATURES, playwrightEnabledFeatures, type PlatformKey } from "./config.js";
import { ensureGoogleDocsOfflineExtension } from "./default-extension.js";
import type { ClientHints, LaunchOptions, SunBrowserFingerprint, WebGLGpu } from "./types.js";
import webglPresets from "./webgl-presets.json" with { type: "json" };
import { isSocksProxy, normalizeProxy } from "./proxy.js";

const CUSTOM_ALPHABET = "hTy1bfRJz4nLPcBCO7WtmNIaGvVeul5Zo8kq32UxrYw_-0gsjp96SDFXQiEMKdHA";
const STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const PROFILE_FILE = ".micrybrowser-profile.json";

const pendingConfigDirs = new Set<string>();
let configDirExitHandlerInstalled = false;

function registerConfigDir(dir: string): void {
  pendingConfigDirs.add(dir);
  if (!configDirExitHandlerInstalled) {
    configDirExitHandlerInstalled = true;
    process.once("exit", () => {
      for (const pending of pendingConfigDirs) {
        try {
          fs.rmSync(pending, { recursive: true, force: true });
        } catch {
          // best effort
        }
      }
    });
  }
}

export function customBase64Encode(input: string | Buffer): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  const standard = buf.toString("base64");
  let out = "";
  for (const ch of standard) {
    const idx = STANDARD_ALPHABET.indexOf(ch);
    out += idx >= 0 ? CUSTOM_ALPHABET[idx] : ch;
  }
  return out;
}

export function customBase64Decode(input: string): string {
  let standard = "";
  for (const ch of input) {
    const idx = CUSTOM_ALPHABET.indexOf(ch);
    standard += idx >= 0 ? STANDARD_ALPHABET[idx] : ch;
  }
  return Buffer.from(standard, "base64").toString("utf8");
}

function randomFrom<T>(values: readonly T[]): T {
  return values[crypto.randomInt(values.length)];
}

export function randomUserId(): string {
  return crypto.randomBytes(16).toString("base64url");
}

function hashString(value: string): number {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (31 * h + value.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function normalizeScreen(
  screen: SunBrowserFingerprint["screen"] | undefined
): [number, number] | undefined {
  if (!screen) return undefined;
  if (Array.isArray(screen)) return [Math.round(screen[0]), Math.round(screen[1])];
  return [Math.round(screen.width), Math.round(screen.height)];
}

function platformDefaults(platform: PlatformKey): {
  navigatorPlatform: string;
  chPlatform: string;
  chPlatformVersion: string;
  chArchitecture: string;
  chBitness: string;
  uaOs: string;
  screens: readonly [number, number][];
} {
  if (platform === "windows-x64") {
    return {
      navigatorPlatform: "Win32",
      chPlatform: "Windows",
      chPlatformVersion: "10.0.0",
      chArchitecture: "x86",
      chBitness: "64",
      uaOs: "Windows NT 10.0; Win64; x64",
      screens: [[1920, 1080], [1920, 1200], [1600, 900], [1536, 864], [1366, 768], [2560, 1440]],
    };
  }
  return {
    navigatorPlatform: "Linux x86_64",
    chPlatform: "Linux",
    chPlatformVersion: "",
    chArchitecture: "x86",
    chBitness: "64",
    uaOs: "X11; Linux x86_64",
    screens: [[1920, 1080], [1600, 900], [1366, 768], [2560, 1440]],
  };
}

type WebGLFamily = keyof typeof webglPresets;

function webglFamily(platform: PlatformKey): WebGLFamily {
  return platform.startsWith("windows") ? "windows" : "linux";
}

/** The GPU SunBrowser reports for a profile: a common real GPU of the platform, chosen by userId. */
export function webglPresetFor(platform: PlatformKey, userId: string): WebGLGpu {
  const gpus: WebGLGpu[] = webglPresets[webglFamily(platform)].gpus;
  return gpus[hashString(userId) % gpus.length];
}

// SunBrowser's WebGLFP file: the reported vendor/renderer, WebGPU adapter info, and
// WebGL parameter overrides by GL constant name. The parameters lift software
// renderers (SwiftShader: 8192) to the limits of the reported GPU class.
export function buildWebglConfig(platform: PlatformKey, gpu: WebGLGpu): Record<string, unknown> {
  return {
    UNMASKED_VENDOR_WEBGL: gpu.vendor,
    UNMASKED_RENDERER_WEBGL: gpu.renderer,
    SUPPORTED_EXTENSIONS: [],
    ...webglPresets[webglFamily(platform)].params,
    ...(gpu.adapter ? { GPUAdapterInfo: gpu.adapter } : {}),
  };
}

export function chromeMajor(chromeVersion: string): string {
  return chromeVersion.split(".")[0] || chromeVersion;
}

export function buildUserAgent(platform: PlatformKey, chromeVersion: string): string {
  const def = platformDefaults(platform);
  return `Mozilla/5.0 (${def.uaOs}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor(chromeVersion)}.0.0.0 Safari/537.36`;
}

export function buildAcceptLanguage(languages: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < languages.length; i++) {
    const q = Math.max(0.1, 1 - i * 0.1);
    parts.push(i === 0 ? languages[0] : `${languages[i]};q=${q.toFixed(1)}`);
  }
  return parts.join(",");
}

export function resolveLanguages(options: { locale?: string; languages?: string[] }): string[] {
  if (options.languages?.length) return [...options.languages];
  if (options.locale) {
    const primary = options.locale.split("-")[0];
    return primary && primary !== options.locale ? [options.locale, primary] : [options.locale];
  }
  return ["en-US", "en"];
}

export interface ResolvedFingerprint {
  userId: string;
  screen: [number, number];
  platform: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  vendor?: string;
  canvasMark: string;
  webglMark: string;
  audioFp: number;
  clientRectFp: number;
  clientHints: ClientHints;
  staticConfig: Record<string, unknown>;
  extendedParams: Record<string, unknown>;
  webrtc?: SunBrowserFingerprint["webrtc"];
  geolocation?: SunBrowserFingerprint["geolocation"];
  webglFp?: string;
  /** Reported GPU; undefined keeps the host GPU. */
  webgl?: WebGLGpu;
  cookiesFile?: string;
  customIcon?: string;
  extensions: string[];
  automationControlled?: boolean;
  disableJsDebugger?: boolean;
  disableSavePassword?: boolean;
  disableBackgroundMode?: boolean;
  doNotTrack?: boolean;
}

function storedProfilePath(userDataDir: string): string {
  return path.join(userDataDir, PROFILE_FILE);
}

// The profile file is shared with the Python package. Files written by older
// Python releases use snake_case keys; they are read as well.
const PYTHON_STORED_KEYS: Record<string, string> = {
  user_id: "userId",
  hardware_concurrency: "hardwareConcurrency",
  device_memory: "deviceMemory",
  canvas_mark: "canvasMark",
  webgl_mark: "webglMark",
  audio_fp: "audioFp",
  client_rect_fp: "clientRectFp",
};

function readStoredFingerprint(userDataDir?: string): Partial<SunBrowserFingerprint> {
  if (!userDataDir) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(storedProfilePath(userDataDir), "utf-8"));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [PYTHON_STORED_KEYS[key] ?? key, value]));
}

function writeStoredFingerprint(userDataDir: string, fp: Partial<SunBrowserFingerprint>): void {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(storedProfilePath(userDataDir), JSON.stringify(fp, null, 2) + "\n", "utf-8");
  } catch {
    // best effort
  }
}

export function resolveFingerprint(
  options: LaunchOptions,
  platform: PlatformKey,
  chromeVersion: string,
  userDataDir?: string
): ResolvedFingerprint {
  const def = platformDefaults(platform);
  const stored = readStoredFingerprint(userDataDir);
  const explicit = options.fingerprint ?? {};
  const fp: SunBrowserFingerprint = {
    ...stored,
    ...explicit,
  };
  if (options.screen !== undefined) fp.screen = options.screen;
  if (options.platform !== undefined) fp.platform = options.platform;
  if (options.hardwareConcurrency !== undefined) fp.hardwareConcurrency = options.hardwareConcurrency;
  if (options.deviceMemory !== undefined) fp.deviceMemory = options.deviceMemory;
  if (options.webrtc !== undefined) fp.webrtc = options.webrtc;
  if (options.geolocation !== undefined) fp.geolocation = options.geolocation;
  if (options.clientHints !== undefined) fp.clientHints = { ...(fp.clientHints ?? {}), ...options.clientHints };

  const userId = fp.userId || randomUserId();
  const screen = normalizeScreen(fp.screen) ?? randomFrom(def.screens);
  const platformString = fp.platform ?? def.navigatorPlatform;
  const hardwareConcurrency = fp.hardwareConcurrency ?? randomFrom([4, 8, 12, 16]);
  const deviceMemory = fp.deviceMemory ?? randomFrom([4, 8]);
  const hasCustomUserId = typeof explicit.userId === "string" && explicit.userId.length > 0;

  // Default: fresh random values per launch/profile. A custom profile (explicit
  // fields or userId) stays consistent, and persistent profiles keep their
  // stored identity across launches.
  let canvasMark: string;
  if (typeof explicit.canvasMark === "string") canvasMark = explicit.canvasMark;
  else if (hasCustomUserId) canvasMark = userId;
  else if (typeof stored.canvasMark === "string") canvasMark = stored.canvasMark;
  else canvasMark = randomUserId();

  let webglMark: string;
  if (typeof explicit.webglMark === "string") webglMark = explicit.webglMark;
  else if (hasCustomUserId) webglMark = userId;
  else if (typeof stored.webglMark === "string") webglMark = stored.webglMark;
  else webglMark = userId;

  const webglChoice = hasCustomUserId ? explicit.webgl : fp.webgl;
  const webgl = webglChoice === "native" ? undefined : (webglChoice ?? webglPresetFor(platform, userId));

  let audioFp: number;
  if (typeof explicit.audioFp === "number") audioFp = explicit.audioFp;
  else if (hasCustomUserId) audioFp = (hashString(userId) % 1_000_000) + 1;
  else if (typeof stored.audioFp === "number") audioFp = stored.audioFp;
  else audioFp = crypto.randomInt(1, 1_000_000);

  let clientRectFp: number;
  if (typeof explicit.clientRectFp === "number") clientRectFp = explicit.clientRectFp;
  else if (hasCustomUserId) clientRectFp = (hashString(userId) % 20000) + 1;
  else if (typeof stored.clientRectFp === "number") clientRectFp = stored.clientRectFp;
  else clientRectFp = (hashString(userId) % 20000) + 1;

  const derivedHints: ClientHints = {
    platform: def.chPlatform,
    platformVersion: def.chPlatformVersion,
    architecture: def.chArchitecture,
    model: "",
    mobile: false,
    wow64: false,
    uaFullVersion: chromeVersion,
    bitness: def.chBitness,
    ...(fp.clientHints ?? {}),
  };

  const resolved: ResolvedFingerprint = {
    userId,
    screen,
    platform: platformString,
    hardwareConcurrency,
    deviceMemory,
    vendor: fp.vendor,
    canvasMark,
    webglMark,
    audioFp,
    clientRectFp,
    clientHints: derivedHints,
    staticConfig: { ...(fp.staticConfig ?? {}) },
    extendedParams: { ...(fp.extendedParams ?? {}) },
    webrtc: fp.webrtc,
    geolocation: fp.geolocation,
    webglFp: fp.webglFp,
    webgl,
    cookiesFile: fp.cookiesFile,
    customIcon: fp.customIcon,
    extensions: [...(options.extensionPaths ?? []), ...(fp.extensions ?? [])],
    automationControlled: fp.automationControlled,
    disableJsDebugger: fp.disableJsDebugger,
    disableSavePassword: fp.disableSavePassword,
    disableBackgroundMode: fp.disableBackgroundMode,
    doNotTrack: fp.doNotTrack,
  };

  if (userDataDir) {
    writeStoredFingerprint(userDataDir, {
      userId,
      screen,
      platform: platformString,
      hardwareConcurrency,
      deviceMemory,
      vendor: fp.vendor,
      canvasMark,
      webglMark,
      webgl: webgl ?? "native",
      audioFp,
      clientRectFp,
    });
  }
  return resolved;
}

export interface SunBrowserPlan {
  args: string[];
  env: Record<string, string | undefined>;
  cleanup: () => Promise<void>;
  fingerprint: ResolvedFingerprint;
}

export interface PlanInput {
  options: LaunchOptions;
  platform: PlatformKey;
  chromeVersion: string;
  headless: boolean;
  userDataDir?: string;
}

// Chromium honours only the last occurrence of a switch, so caller-supplied
// feature lists are combined with ours instead of replacing them. A feature the
// caller enables is removed from our disable list, and vice versa.
const OPPOSITE_FEATURE_SWITCH: Record<string, string> = {
  "--enable-features": "--disable-features",
  "--disable-features": "--enable-features",
  "--enable-blink-features": "--disable-blink-features",
  "--disable-blink-features": "--enable-blink-features",
};

function featureList(arg: string | undefined): string[] {
  if (!arg) return [];
  return arg.slice(arg.indexOf("=") + 1).split(",").filter(Boolean);
}

export function mergeArgs(base: string[], overrides: string[]): string[] {
  const map = new Map<string, string>();
  for (const arg of base) {
    if (!arg.startsWith("--")) continue;
    map.set(arg.split("=")[0], arg);
  }
  for (const arg of overrides) {
    if (!arg.startsWith("--")) {
      map.set(`\0${arg}`, arg);
      continue;
    }
    const name = arg.split("=")[0];
    const opposite = OPPOSITE_FEATURE_SWITCH[name];
    if (!opposite) {
      map.set(name, arg);
      continue;
    }
    const added = featureList(arg);
    // "Feature:param/value" and "Feature<Trial" name the same feature as "Feature".
    const addedNames = new Set(added.map((f) => f.split(/[:<]/)[0]));
    const own = featureList(map.get(name)).filter((f) => !addedNames.has(f.split(/[:<]/)[0]));
    map.set(name, `${name}=${[...own, ...added].join(",")}`);
    const kept = featureList(map.get(opposite)).filter((f) => !addedNames.has(f.split(/[:<]/)[0]));
    if (kept.length) map.set(opposite, `${opposite}=${kept.join(",")}`);
    else map.delete(opposite);
  }
  return [...map.values()];
}

export async function createSunBrowserPlan(input: PlanInput): Promise<SunBrowserPlan> {
  const { options, platform, chromeVersion, headless, userDataDir } = input;
  const languages = resolveLanguages(options);
  const locale = options.locale ?? languages[0] ?? "en-US";
  const timezone = options.timezone;
  const stealth = options.stealthArgs !== false;
  const cdpMask = options.cdpMask !== false;
  const now = options.startTime ?? Math.floor(Date.now() / 1000);

  const fp = resolveFingerprint(options, platform, chromeVersion, userDataDir);
  const proxy = normalizeProxy(options.proxy);
  const socks = !!proxy && isSocksProxy(proxy);
  if (socks && !stealth && (proxy.username || proxy.password)) {
    throw new Error("SOCKS proxy credentials need stealthArgs: SunBrowser receives them with its fingerprint");
  }
  // Playwright cannot carry SOCKS credentials, so SOCKS proxies go to SunBrowser
  // directly (credentials travel as ProxyUser/ProxyPassword below).
  const proxyArgs = socks
    ? [`--proxy-server=${proxy.server}`, ...(proxy.bypass ? [`--proxy-bypass-list=${proxy.bypass}`] : [])]
    : [];

  const baseArgs: string[] = [
    "--disable-background-mode",
    "--protected-disable-safe-open",
    `--protected-starttime=${now}`,
    `--disable-features=${SUNBROWSER_DISABLED_FEATURES}`,
    `--enable-features=${playwrightEnabledFeatures()}`,
  ];

  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "micrybrowser-"));
  const cleanup = async (): Promise<void> => {
    pendingConfigDirs.delete(configDir);
    await fs.promises.rm(configDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    if (stealth) {
      const extendedParams: Record<string, unknown> = {
        UserId: fp.userId,
        Langs: languages.join(","),
        AcceptLang: buildAcceptLanguage(languages),
        ScreenSize: `${fp.screen[0]},${fp.screen[1]}`,
        HardwareConcurrency: fp.hardwareConcurrency,
        DeviceMemory: fp.deviceMemory,
        Platform: fp.platform,
        CanvasMark: fp.canvasMark,
        WebGLMark: fp.webglMark,
        AudioFp: fp.audioFp,
        ClientRectFp: fp.clientRectFp,
        StartTime: now,
        ...(timezone ? { TimeZone: timezone } : {}),
        ...(fp.vendor ? { Vendor: fp.vendor } : {}),
        ...(fp.webglFp ? { WebGLFP: fp.webglFp } : {}),
        ...(fp.cookiesFile ? { CookiesFile: fp.cookiesFile } : {}),
        ...(fp.customIcon ? { CustomIcon: fp.customIcon } : {}),
        ...(fp.doNotTrack ? { EnableDoNotTrack: true } : {}),
        ...(fp.disableBackgroundMode ? { DisableBackgroundMode: true } : {}),
        ...(fp.disableSavePassword ? { DisableSavePassword: true } : {}),
        ...(proxy?.username ? { ProxyUser: proxy.username } : {}),
        ...(proxy?.password ? { ProxyPassword: proxy.password } : {}),
        ...(!fp.webrtc || fp.webrtc === "disabled"
          ? { DisableWebRTC: true }
          : {
              WebRTCAddress: fp.webrtc.address,
              ...(fp.webrtc.localAddress ? { WebRTCLocalAddress: fp.webrtc.localAddress } : {}),
              ...(fp.webrtc.allowScanPorts !== undefined ? { AllowScanPorts: fp.webrtc.allowScanPorts } : {}),
            }),
        ...(fp.geolocation
          ? {
              Geoposition: `${fp.geolocation.latitude},${fp.geolocation.longitude},${fp.geolocation.accuracy ?? 100}`,
            }
          : {}),
        ...(fp.extendedParams ?? {}),
      };
  
      // AdsPower mirrors sunBrowserParams into StaticConfig (except a small set);
      // SunBrowser reads several fields (DisableWebRTC, WebRTCAddress, ...) from there.
      const staticExcluded = new Set([
        "CustomIcon",
        "WebGLFP",
        "StaticConfig",
        "CookiesFile",
        "DynamicConfig",
        "Geoposition",
        "TimeZone",
      ]);
      const mirrored: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(extendedParams)) {
        if (!staticExcluded.has(key)) mirrored[key] = value;
      }
      const staticConfig: Record<string, unknown> = {
        ...mirrored,
        Langs: languages.join(","),
        AcceptLang: buildAcceptLanguage(languages),
        UserAgentMetadata: fp.clientHints,
        ...(timezone ? { TimeZone: timezone } : {}),
        ...(cdpMask || fp.disableJsDebugger ? { DisableJsDebugger: fp.disableJsDebugger ?? true } : {}),
        ...(fp.automationControlled !== undefined ? { AutomationControlled: fp.automationControlled } : {}),
        ...(fp.staticConfig ?? {}),
      };
  
      try {
        const staticPath = path.join(configDir, "static.cfg");
        const dynamicPath = path.join(configDir, "dynamic.cfg");
        fs.writeFileSync(staticPath, customBase64Encode(JSON.stringify(staticConfig)), "utf-8");
        fs.writeFileSync(
          dynamicPath,
          customBase64Encode(JSON.stringify(timezone ? { TimeZone: timezone } : {})),
          "utf-8"
        );
        extendedParams.StaticConfig = staticPath;
        extendedParams.DynamicConfig = dynamicPath;
  
        if (!fp.webglFp && fp.webgl) {
          const webglPath = path.join(configDir, "webgl.json");
          fs.writeFileSync(webglPath, JSON.stringify(buildWebglConfig(platform, fp.webgl)), "utf-8");
          extendedParams.WebGLFP = webglPath;
        }
        const ua = options.userAgent ?? buildUserAgent(platform, chromeVersion);
        baseArgs.push(
          `--user-agent=${ua}`,
          `--lang=${locale}`,
          `--window-size=${fp.screen[0]},${fp.screen[1]}`,
          `--protected-userid=${fp.userId}`,
          `--protected-screensize=${fp.screen[0]},${fp.screen[1]}`,
          `--protected-platform=${fp.platform}`,
          `--protected-hardwareconcurrency=${fp.hardwareConcurrency}`,
          `--protected-devicememory=${fp.deviceMemory}`,
          `--protected-canvasmark=${fp.canvasMark}`,
          `--protected-webglmark=${fp.webglMark}`,
          `--protected-audiofp=${fp.audioFp}`,
          `--protected-clientrectfp=${fp.clientRectFp}`,
          ...(fp.vendor ? [`--protected-vendor=${fp.vendor}`] : []),
          `--extended-parameters=${customBase64Encode(JSON.stringify(extendedParams))}`
        );
        if (!headless || platform.startsWith("windows")) {
          baseArgs.push("--ignore-gpu-blocklist");
        }
      } catch (err) {
        await fs.promises.rm(configDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    const extensions = [...fp.extensions];
    if (options.googleDocsOffline !== false) {
      extensions.unshift(
        await ensureGoogleDocsOfflineExtension({
          cacheDir: options.cacheDir,
          chromeVersion,
        })
      );
    }
    fp.extensions = extensions;
    if (extensions.length) {
      const ext = extensions.map((p) => path.resolve(p)).join(",");
      baseArgs.push(`--load-extension=${ext}`, `--disable-extensions-except=${ext}`);
    }
    registerConfigDir(configDir);
  } catch (err) {
    pendingConfigDirs.delete(configDir);
    await fs.promises.rm(configDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const args = mergeArgs(baseArgs, [...proxyArgs, ...(options.args ?? [])]);

  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(cdpMask ? { DISABLE_CONSOLE_OUT: "true", REFUSE_JS_DEBUGGER: "true" } : {}),
    ...(timezone ? { TZ: timezone } : {}),
  };

  return { args, env, cleanup, fingerprint: fp };
}
