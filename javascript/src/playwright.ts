/**
 * Playwright launch wrapper for micrybrowser (SunBrowser).
 */

import { chromium } from "playwright-core";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  LaunchOptions as PlaywrightLaunchOptions,
  Page,
} from "playwright-core";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ignoreDefaultArgs } from "./config.js";
import { resolveBinary } from "./download.js";
import { resolveGeoip } from "./geoip.js";
import { isSocksProxy, normalizeProxy, proxyToPlaywright } from "./proxy.js";
import { createSunBrowserPlan, resolveLanguages } from "./sunbrowser.js";
import type {
  LaunchContextOptions,
  LaunchOptions,
  LaunchPersistentContextOptions,
} from "./types.js";
import { resolveConfig, type HumanConfig, type HumanPreset } from "./human/config.js";
import { patchBrowser, patchContext } from "./human/patch.js";
import { installCdpStackCapturePatch } from "./cdp.js";

installCdpStackCapturePatch();

function resolveHumanConfig(
  preset: HumanPreset | undefined,
  overrides: Partial<HumanConfig> | undefined
): HumanConfig {
  return resolveConfig(preset ?? "default", overrides);
}

export function buildContextOptions(options: LaunchContextOptions = {}): BrowserContextOptions {
  const { locale: _locale, timezoneId: _timezoneId, ...rest } = (options.contextOptions ?? {}) as BrowserContextOptions & {
    timezoneId?: string;
  };
  return {
    ...rest,
    ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
    viewport: null,
  } as BrowserContextOptions;
}

// browser.newPage() creates its context through browser.newContext(), so this
// one patch covers both entry points.
function applyDefaultNoViewport(browser: Browser): void {
  const origNewContext = browser.newContext.bind(browser);
  browser.newContext = ((opts?: Parameters<typeof origNewContext>[0]) =>
    origNewContext(opts?.viewport === undefined ? { ...opts, viewport: null } : opts)) as typeof browser.newContext;
}

export interface LaunchPlan {
  launchOptions: PlaywrightLaunchOptions;
  cleanup: () => Promise<void>;
  chromeVersion: string;
  extensions: string[];
}

async function buildLaunchPlan(
  options: LaunchOptions,
  userDataDir?: string
): Promise<LaunchPlan> {
  let resolvedOptions = options;
  if (options.geoip) {
    const geo = await resolveGeoip(options.proxy);
    if (geo) {
      resolvedOptions = {
        ...options,
        timezone: options.timezone ?? geo.timezone,
        locale: options.locale ?? geo.locale,
      };
    }
  }

  const resolved = await resolveBinary({
    browserVersion: resolvedOptions.browserVersion,
    manifestUrl: resolvedOptions.manifestUrl,
    manifestPath: resolvedOptions.manifestPath,
    cacheDir: resolvedOptions.cacheDir,
    googleDocsOffline: resolvedOptions.googleDocsOffline,
  });
  const chromeVersion =
    resolved.entry?.chrome_version ??
    (resolved.entry?.kernel ? `${resolved.entry.kernel}.0.0.0` : "158.0.0.0");

  const normalizedProxy = normalizeProxy(resolvedOptions.proxy);
  const {
    env: userEnv,
    args: userArgs,
    ignoreDefaultArgs: userIgnore,
    ...restLaunchOptions
  } = resolvedOptions.launchOptions ?? {};
  const plan = await createSunBrowserPlan({
    // launchOptions.args are merged like options.args instead of replacing ours.
    options: Array.isArray(userArgs) ? { ...resolvedOptions, args: [...(resolvedOptions.args ?? []), ...userArgs] } : resolvedOptions,
    platform: resolved.platform,
    chromeVersion,
    headless: resolvedOptions.headless ?? true,
    userDataDir,
  });

  // SOCKS proxies are passed to SunBrowser by the plan (see createSunBrowserPlan).
  const pwProxy = isSocksProxy(normalizedProxy) ? undefined : proxyToPlaywright(normalizedProxy);
  const env = {
    ...plan.env,
    ...(userEnv as Record<string, string | undefined> | undefined),
  };

  const launchOptions = {
    executablePath: resolved.binaryPath,
    headless: resolvedOptions.headless ?? true,
    args: plan.args,
    // Merged: replacing ours would bring back --enable-automation.
    ignoreDefaultArgs:
      userIgnore === true ? true : [...ignoreDefaultArgs(resolved.platform), ...(Array.isArray(userIgnore) ? userIgnore : [])],
    // Playwright disables the Chromium sandbox by default. Keep it on where it works
    // out of the box; Linux leaves it off (root, containers, and AppArmor-restricted
    // user namespaces make it fail). Override with launchOptions.chromiumSandbox.
    chromiumSandbox: process.platform !== "linux",
    env,
    ...(pwProxy ? { proxy: pwProxy } : {}),
    ...restLaunchOptions,
  } as PlaywrightLaunchOptions;

  return { launchOptions, cleanup: plan.cleanup, chromeVersion, extensions: plan.fingerprint.extensions };
}

/**
 * Chromium only enables extensions in a persistent context; `browser.newContext()`
 * creates an incognito context where --load-extension is ignored. When extensions
 * are loaded, `launch()` therefore backs every context with its own temporary
 * persistent profile (one browser process per context) and presents the usual
 * Playwright Browser surface.
 */
class PersistentExtensionBrowser extends EventEmitter {
  private readonly launchOptions: PlaywrightLaunchOptions;
  private readonly cleanupPlan: () => Promise<void>;
  private readonly versionString: string;
  private readonly contextsList: BrowserContext[] = [];
  private readonly profileDirs = new Set<string>();
  private readonly activeBrowsers = new Set<Browser>();
  private defaultContext: BrowserContext | null = null;
  private defaultUsed = false;
  private closed = false;

  private constructor(launchOptions: PlaywrightLaunchOptions, cleanupPlan: () => Promise<void>, versionString: string) {
    super();
    this.launchOptions = launchOptions;
    this.cleanupPlan = cleanupPlan;
    this.versionString = versionString;
  }

  static async create(plan: LaunchPlan): Promise<PersistentExtensionBrowser> {
    const instance = new PersistentExtensionBrowser(plan.launchOptions, plan.cleanup, plan.chromeVersion);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micrybrowser-profile-"));
    try {
      const context = await chromium.launchPersistentContext(dir, {
        ...plan.launchOptions,
        viewport: null,
      } as Parameters<typeof chromium.launchPersistentContext>[1]);
      instance.defaultContext = context;
      instance.trackContext(context, dir);
      return instance;
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private trackContext(context: BrowserContext, dir: string): void {
    this.profileDirs.add(dir);
    const underlying = context.browser();
    if (underlying) {
      this.activeBrowsers.add(underlying);
      underlying.on("disconnected", () => {
        this.activeBrowsers.delete(underlying);
        if (!this.closed && this.activeBrowsers.size === 0) this.emit("disconnected");
      });
    }
    const origClose = context.close.bind(context);
    context.close = (async (...args: Parameters<typeof origClose>) => {
      try {
        await origClose(...args);
      } finally {
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
        this.profileDirs.delete(dir);
        const index = this.contextsList.indexOf(context);
        if (index >= 0) this.contextsList.splice(index, 1);
        if (this.defaultContext === context) this.defaultContext = null;
      }
    }) as typeof context.close;
  }

  private async launchContextWithOptions(options: BrowserContextOptions): Promise<BrowserContext> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micrybrowser-profile-"));
    try {
      const context = await chromium.launchPersistentContext(dir, {
        ...this.launchOptions,
        ...options,
      } as Parameters<typeof chromium.launchPersistentContext>[1]);
      this.trackContext(context, dir);
      return context;
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  private normalizeContextOptions(options?: BrowserContextOptions): BrowserContextOptions {
    const normalized = { ...(options ?? {}) } as BrowserContextOptions & { viewport?: unknown };
    if (normalized.viewport === undefined) normalized.viewport = null;
    return normalized;
  }

  async newContext(options?: BrowserContextOptions): Promise<BrowserContext> {
    if (this.closed) throw new Error("Browser is closed");
    const normalized = this.normalizeContextOptions(options);
    const isDefaultOnly = Object.keys(normalized).every((key) => key === "viewport" && normalized.viewport === null);
    if (!this.defaultUsed) {
      this.defaultUsed = true;
      if (isDefaultOnly && this.defaultContext) {
        this.contextsList.push(this.defaultContext);
        return this.defaultContext;
      }
      if (this.defaultContext) {
        const unused = this.defaultContext;
        this.defaultContext = null;
        await unused.close().catch(() => {});
      }
    }
    const context = await this.launchContextWithOptions(normalized);
    this.contextsList.push(context);
    return context;
  }

  async newPage(options?: BrowserContextOptions): Promise<Page> {
    const context = await this.newContext(options);
    return context.newPage();
  }

  contexts(): BrowserContext[] {
    return [...this.contextsList];
  }

  version(): string {
    return this.versionString;
  }

  isConnected(): boolean {
    return !this.closed;
  }

  getActiveBrowser(): Browser | undefined {
    return this.contextsList[0]?.browser() ?? this.defaultContext?.browser() ?? [...this.activeBrowsers][0];
  }

  waitForEvent(event: string | symbol, options?: { timeout?: number }): Promise<unknown> {
    // Node 20 has no Promise.withResolvers; the executor form keeps it typed.
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onEvent = (...args: unknown[]) => {
        cleanup();
        resolve(args.length > 1 ? args : args[0]);
      };
      const cleanup = () => {
        this.off(event, onEvent);
        clearTimeout(timer);
      };
      this.once(event, onEvent);
      if (options?.timeout) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Timeout ${options.timeout}ms exceeded while waiting for event "${String(event)}"`));
        }, options.timeout);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const contexts = new Set<BrowserContext>(this.contextsList);
    if (this.defaultContext) contexts.add(this.defaultContext);
    this.contextsList.length = 0;
    this.defaultContext = null;
    for (const context of contexts) {
      try {
        await context.close();
      } catch {
        // best effort
      }
    }
    for (const browser of [...this.activeBrowsers]) {
      try {
        await browser.close();
      } catch {
        // best effort
      }
    }
    this.activeBrowsers.clear();
    for (const dir of [...this.profileDirs]) {
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
    this.profileDirs.clear();
    await this.cleanupPlan();
    this.emit("disconnected");
  }
}

function asBrowser(instance: PersistentExtensionBrowser): Browser {
  return new Proxy(instance as unknown as Browser, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      const active = instance.getActiveBrowser();
      if (!active) return undefined;
      const value = (active as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(active) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value);
    },
  });
}

export async function buildLaunchOptions(options: LaunchOptions = {}): Promise<PlaywrightLaunchOptions> {
  const plan = await buildLaunchPlan(options);
  return plan.launchOptions;
}

export async function launch(options: LaunchOptions = {}): Promise<Browser> {
  const plan = await buildLaunchPlan(options);
  if (plan.extensions.length > 0) {
    let instance: PersistentExtensionBrowser;
    try {
      instance = await PersistentExtensionBrowser.create(plan);
    } catch (err) {
      await plan.cleanup();
      throw err;
    }
    const browser = asBrowser(instance);
    if (options.humanize) {
      patchBrowser(browser, resolveHumanConfig(options.humanPreset, options.humanConfig));
    }
    return browser;
  }

  let browser: Browser;
  try {
    browser = await chromium.launch(plan.launchOptions);
  } catch (err) {
    await plan.cleanup();
    throw err;
  }
  const origClose = browser.close.bind(browser);
  browser.close = (async (closeOptions?: { reason?: string }) => {
    try {
      await origClose(closeOptions);
    } finally {
      await plan.cleanup();
    }
  }) as typeof browser.close;

  applyDefaultNoViewport(browser);
  if (options.humanize) {
    patchBrowser(browser, resolveHumanConfig(options.humanPreset, options.humanConfig));
  }
  return browser;
}

export async function launchContext(options: LaunchContextOptions = {}): Promise<BrowserContext> {
  const geo = options.geoip ? await resolveGeoip(options.proxy) : null;
  const resolved: LaunchContextOptions = geo
    ? {
        ...options,
        timezone: options.timezone ?? geo.timezone,
        locale: options.locale ?? geo.locale,
      }
    : options;

  const browser = await launch({
    ...resolved,
    geoip: false,
    humanize: false,
  });

  let context: BrowserContext;
  try {
    context = await browser.newContext(buildContextOptions(resolved));
  } catch (err) {
    await browser.close();
    throw err;
  }

  const origClose = context.close.bind(context);
  context.close = (async (closeOptions?: { reason?: string }) => {
    try {
      await origClose(closeOptions);
    } finally {
      await browser.close();
    }
  }) as typeof context.close;

  if (resolved.humanize) {
    patchContext(context, resolveHumanConfig(resolved.humanPreset, resolved.humanConfig));
  }
  return context;
}

export async function launchPersistentContext(
  options: LaunchPersistentContextOptions
): Promise<BrowserContext> {
  const plan = await buildLaunchPlan(options, options.userDataDir);
  const contextOptions = {
    ...buildContextOptions(options),
    ...plan.launchOptions,
    viewport: null,
  } as Parameters<typeof chromium.launchPersistentContext>[1];

  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(options.userDataDir, contextOptions);
  } catch (err) {
    await plan.cleanup();
    throw err;
  }

  const origClose = context.close.bind(context);
  context.close = (async (closeOptions?: { reason?: string }) => {
    try {
      await origClose(closeOptions);
    } finally {
      await plan.cleanup();
    }
  }) as typeof context.close;

  if (options.humanize) {
    patchContext(context, resolveHumanConfig(options.humanPreset, options.humanConfig));
  }
  return context;
}

export async function humanizeBrowser(browser: Browser, options: LaunchOptions = {}): Promise<void> {
  if (!options.humanize) return;
  patchBrowser(browser, resolveHumanConfig(options.humanPreset, options.humanConfig));
}

export { resolveLanguages };
