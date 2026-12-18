/**
 * Playwright launch wrapper for micrybrowser (SunBrowser).
 */

import { chromium } from "playwright-core";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  LaunchOptions as PlaywrightLaunchOptions,
} from "playwright-core";

import { ignoreDefaultArgs } from "./config.js";
import { PAGE_INIT_SCRIPT } from "./stealth.js";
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
  browser.newContext = (async (opts?: Parameters<typeof origNewContext>[0]) => {
    const context = await origNewContext(opts?.viewport === undefined ? { ...opts, viewport: null } : opts);
    await context.addInitScript(PAGE_INIT_SCRIPT);
    return context;
  }) as typeof browser.newContext;
}

export interface LaunchPlan {
  launchOptions: PlaywrightLaunchOptions;
  cleanup: () => Promise<void>;
  chromeVersion: string;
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

  return { launchOptions, cleanup: plan.cleanup, chromeVersion };
}

export async function buildLaunchOptions(options: LaunchOptions = {}): Promise<PlaywrightLaunchOptions> {
  const plan = await buildLaunchPlan(options);
  return plan.launchOptions;
}

export async function launch(options: LaunchOptions = {}): Promise<Browser> {
  const plan = await buildLaunchPlan(options);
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

  await context.addInitScript(PAGE_INIT_SCRIPT);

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
