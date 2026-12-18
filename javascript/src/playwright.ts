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
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { ignoreDefaultArgs } from "./config.js";
import { buildChromeVersion, resolveBinary } from "./download.js";
import { resolveGeoip } from "./geoip.js";
import { createSunBrowserPlan, registerTempDir, removeTempDir } from "./sunbrowser.js";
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
  extensions: string[];
}

async function buildLaunchPlan(
  options: LaunchOptions,
  userDataDir?: string
): Promise<LaunchPlan> {
  if (options.launchOptions?.executablePath !== undefined) {
    throw new Error("micrybrowser runs only the SunBrowser build of its release; launchOptions.executablePath is not supported");
  }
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

  const resolved = await resolveBinary({ cacheDir: resolvedOptions.cacheDir });
  const chromeVersion = buildChromeVersion(resolved.entry);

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
    ...restLaunchOptions,
  } as PlaywrightLaunchOptions;

  return { launchOptions, cleanup: plan.cleanup, extensions: plan.extensions };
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
  private readonly spareOptions: BrowserContextOptions;
  private readonly cleanupPlan: () => Promise<void>;
  private readonly contextsList: BrowserContext[] = [];
  private readonly profileDirs = new Set<string>();
  private readonly activeBrowsers = new Set<Browser>();
  private readonly closingBrowsers = new WeakSet<Browser>();
  /** Launched with the browser; handed out by the first newContext() with the same options. */
  private spareContext: BrowserContext | null = null;
  private closed = false;

  /** Version of the running SunBrowser, taken from its first process. */
  private versionString = "";

  private constructor(
    launchOptions: PlaywrightLaunchOptions,
    spareOptions: BrowserContextOptions,
    cleanupPlan: () => Promise<void>
  ) {
    super();
    this.launchOptions = launchOptions;
    this.spareOptions = spareOptions;
    this.cleanupPlan = cleanupPlan;
  }

  static async create(plan: LaunchPlan, contextOptions?: BrowserContextOptions): Promise<PersistentExtensionBrowser> {
    const spareOptions = contextOptions?.viewport === undefined ? { ...contextOptions, viewport: null } : contextOptions;
    const instance = new PersistentExtensionBrowser(plan.launchOptions, spareOptions, plan.cleanup);
    instance.spareContext = await instance.launchContext(spareOptions);
    return instance;
  }

  private trackContext(context: BrowserContext, dir: string): void {
    this.profileDirs.add(dir);
    const underlying = context.browser();
    if (underlying) {
      this.versionString ||= underlying.version();
      this.activeBrowsers.add(underlying);
      underlying.on("disconnected", () => {
        this.activeBrowsers.delete(underlying);
        // Closing a context ends its process; only an unexpected exit of the last one disconnects.
        if (!this.closed && !this.closingBrowsers.has(underlying) && this.activeBrowsers.size === 0) {
          this.emit("disconnected");
        }
      });
    }
    const origClose = context.close.bind(context);
    context.close = (async (...args: Parameters<typeof origClose>) => {
      if (underlying) this.closingBrowsers.add(underlying);
      try {
        await origClose(...args);
      } finally {
        await removeTempDir(dir);
        this.profileDirs.delete(dir);
        const index = this.contextsList.indexOf(context);
        if (index >= 0) this.contextsList.splice(index, 1);
        if (this.spareContext === context) this.spareContext = null;
      }
    }) as typeof context.close;
  }

  private async launchContext(options: BrowserContextOptions): Promise<BrowserContext> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "micrybrowser-profile-"));
    registerTempDir(dir);
    try {
      const context = await chromium.launchPersistentContext(dir, {
        ...this.launchOptions,
        ...options,
        // Context options never pick another browser.
        executablePath: this.launchOptions.executablePath,
      } as Parameters<typeof chromium.launchPersistentContext>[1]);
      this.trackContext(context, dir);
      return context;
    } catch (err) {
      await removeTempDir(dir);
      throw err;
    }
  }

  async newContext(options?: BrowserContextOptions): Promise<BrowserContext> {
    if (this.closed) throw new Error("Browser is closed");
    const normalized = options?.viewport === undefined ? { ...options, viewport: null } : options;
    const spare = this.spareContext;
    this.spareContext = null;
    if (spare && isDeepStrictEqual(normalized, this.spareOptions)) {
      this.contextsList.push(spare);
      return spare;
    }
    let context: BrowserContext;
    try {
      context = await this.launchContext(normalized);
    } catch (err) {
      this.spareContext = spare;
      throw err;
    }
    this.contextsList.push(context);
    // Closed only now, so the browser never runs without a process in between.
    await spare?.close().catch(() => {});
    return context;
  }

  async newPage(options?: BrowserContextOptions): Promise<Page> {
    const context = await this.newContext(options);
    // A persistent context opens with one blank tab: reuse it instead of leaving it behind.
    const pages = context.pages();
    const page = pages.length === 1 && pages[0].url() === "about:blank" ? pages[0] : await context.newPage();
    // Like Browser.newPage(), the page owns its context.
    page.once("close", () => {
      context.close().catch(() => {});
    });
    return page;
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
    return this.contextsList[0]?.browser() ?? this.spareContext?.browser() ?? [...this.activeBrowsers][0];
  }

  waitForEvent(event: string | symbol, options?: { timeout?: number }): Promise<unknown> {
    // Playwright's default; 0 disables the timeout.
    const timeout = options?.timeout ?? 30_000;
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
      if (timeout > 0) {
        timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Timeout ${timeout}ms exceeded while waiting for event "${String(event)}"`));
        }, timeout);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const contexts = [...this.contextsList, ...(this.spareContext ? [this.spareContext] : [])];
    this.contextsList.length = 0;
    this.spareContext = null;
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
    for (const dir of [...this.profileDirs]) await removeTempDir(dir);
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
  return launchBrowser(options);
}

/** `contextOptions`: options of the first context, prelaunched when extensions are loaded. */
async function launchBrowser(options: LaunchOptions, contextOptions?: BrowserContextOptions): Promise<Browser> {
  const plan = await buildLaunchPlan(options);
  if (plan.extensions.length > 0) {
    let instance: PersistentExtensionBrowser;
    try {
      instance = await PersistentExtensionBrowser.create(plan, contextOptions);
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

  const contextOptions = buildContextOptions(resolved);
  const browser = await launchBrowser(
    {
      ...resolved,
      geoip: false,
      humanize: false,
    },
    contextOptions
  );

  let context: BrowserContext;
  try {
    context = await browser.newContext(contextOptions);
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

export function humanizeBrowser(
  browser: Browser,
  options: { humanPreset?: HumanPreset; humanConfig?: Partial<HumanConfig> } = {}
): void {
  patchBrowser(browser, resolveHumanConfig(options.humanPreset, options.humanConfig));
}
