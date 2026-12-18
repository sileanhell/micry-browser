/**
 * Live detection runner for the JS wrapper.
 *
 * Launches the real SunBrowser binary and checks:
 *  - deterministic local fingerprint / header / humanize invariants
 *  - public bot-detection sites (bot.incolumitas.com, browserscan.net, bot.sannysoft.com,
 *    deviceandbrowserinfo.com, bot-detector.rebrowser.net, BotD, CreepJS,
 *    demo.fingerprint.com, fingerprint-scan.com)
 *  - captchas (reCAPTCHA v3 score, Cloudflare Turnstile)
 *
 * Usage: node tests/detection.test.mjs [--output result.json] [--quick]
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { launch, binaryInfo } from "../dist/index.js";
import { getPlatformKey } from "../dist/config.js";
import { webglPresetFor } from "../dist/sunbrowser.js";

const args = process.argv.slice(2);
const outputPath = args.includes("--output") ? args[args.indexOf("--output") + 1] : null;
const quick = args.includes("--quick");

const checks = [];
const startedAt = new Date().toISOString();
const t0 = Date.now();

function record(name, ok, details = {}, blocking = true) {
  checks.push({ name, ok: Boolean(ok), blocking, ...(details && Object.keys(details).length ? { details } : {}) });
  console.log(`${ok ? "PASS" : blocking ? "FAIL" : "SOFT"} ${name}${details.error ? `: ${details.error}` : ""}`);
}

async function runCheck(name, fn, { blocking = true } = {}) {
  try {
    const details = (await fn()) ?? {};
    record(name, true, details, blocking);
    return true;
  } catch (err) {
    record(name, false, { error: String(err?.message ?? err).slice(0, 500) }, blocking);
    return false;
  }
}

/** External sites hiccup: give each live check a second attempt. */
async function withRetry(fn, attempts = 2) {
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

function expectedPlatform() {
  return process.platform === "win32" ? "Win32" : "Linux x86_64";
}

function expectedChPlatform() {
  return process.platform === "win32" ? "Windows" : "Linux";
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function withPage(options, fn) {
  const browser = await launch(options);
  try {
    const context = await browser.newContext({ viewport: null });
    const page = await context.newPage();
    return await fn({ browser, context, page });
  } finally {
    await browser.close().catch(() => {});
  }
}

async function withBrowser(options, fn) {
  const browser = await launch(options);
  try {
    return await fn(browser);
  } finally {
    await browser.close().catch(() => {});
  }
}

function startLocalServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/headers") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(req.headers));
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<!doctype html><html><head><title>micry local</title></head><body>
        <button id="btn" onclick="window.__clicked=true">Click me</button>
        <input id="inp" />
        <button id="cnt" onclick="window.__count=(window.__count||0)+1">Count</button>
        <input id="q" oninput="history.replaceState(null,'','?q='+encodeURIComponent(this.value))" />
        <textarea id="ta"></textarea>
        <script>
          window.__ev = { moves: 0, keys: 0 };
          addEventListener("mousemove", (e) => { if (e.isTrusted) window.__ev.moves++; }, true);
          addEventListener("keydown", (e) => { if (e.isTrusted) window.__ev.keys++; }, true);
        </script>
      </body></html>`);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

async function fingerprintOf(page) {
  return page.evaluate(async () => {
    const canvasHash = (() => {
      const c = document.createElement("canvas");
      c.width = 220;
      c.height = 60;
      const x = c.getContext("2d");
      x.textBaseline = "top";
      x.font = "16px Arial";
      x.fillStyle = "#123456";
      x.fillRect(0, 0, 220, 60);
      x.fillStyle = "#fedcba";
      x.fillText("micrybrowser canvas \u2603", 4, 8);
      return c.toDataURL();
    })();
    const webgl = await (async () => {
      try {
        const c = document.createElement("canvas");
        const g = c.getContext("webgl");
        const e = g && g.getExtension("WEBGL_debug_renderer_info");
        if (!e) return null;
        const workerRenderer = await new Promise((resolve) => {
          const src = `const g=new OffscreenCanvas(1,1).getContext('webgl');const e=g&&g.getExtension('WEBGL_debug_renderer_info');postMessage(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null)`;
          const w = new Worker(URL.createObjectURL(new Blob([src])));
          w.onmessage = (ev) => resolve(ev.data);
          w.onerror = () => resolve("worker error");
        });
        return {
          vendor: g.getParameter(e.UNMASKED_VENDOR_WEBGL),
          renderer: g.getParameter(e.UNMASKED_RENDERER_WEBGL),
          maxTextureSize: g.getParameter(g.MAX_TEXTURE_SIZE),
          workerRenderer,
        };
      } catch (err) {
        return { error: String(err) };
      }
    })();
    const audioHash = await (async () => {
      try {
        const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const ctx = new Offline(1, 44100, 44100);
        const osc = ctx.createOscillator();
        osc.type = "triangle";
        osc.frequency.value = 10000;
        const gain = ctx.createGain();
        gain.gain.value = 0.5;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(0);
        const buf = await ctx.startRendering();
        const data = buf.getChannelData(0);
        let sum = 0;
        for (let i = 0; i < data.length; i += 97) sum += data[i];
        return String(sum);
      } catch (err) {
        return `err:${String(err)}`;
      }
    })();
    const uad = navigator.userAgentData;
    const high = uad ? await uad.getHighEntropyValues(["architecture", "bitness", "model", "platformVersion", "uaFullVersion"]) : null;
    return {
      ua: navigator.userAgent,
      webdriver: navigator.webdriver,
      webdriverIn: "webdriver" in navigator,
      platform: navigator.platform,
      languages: [...navigator.languages],
      language: navigator.language,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemory: navigator.deviceMemory,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.colorDepth],
      window: [innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio],
      chrome: typeof window.chrome === "object" && window.chrome !== null ? Object.keys(window.chrome) : [],
      plugins: navigator.plugins.length,
      mimeTypes: navigator.mimeTypes.length,
      uad: uad ? { brands: uad.brands, platform: uad.platform, mobile: uad.mobile, high } : null,
      webgl,
      canvasHash,
      audioHash,
    };
  });
}

async function runLocalChecks() {
  const { server, port } = await startLocalServer();
  const base = `http://127.0.0.1:${port}`;
  const userId = Buffer.from("0123456789abcdef").toString("base64url");
  const expectedPlat = expectedPlatform();
  const commonOptions = {
    headless: true,
    locale: "en-US",
    languages: ["en-US", "en"],
    timezone: "America/New_York",
    humanize: true,
    fingerprint: {
      userId,
      screen: [1920, 1080],
      platform: expectedPlat,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      canvasMark: "seed-a",
      webglMark: "micry-webgl-seed",
    },
  };
  let fp;
  let chromeVersion = null;
  try {
    await withBrowser(commonOptions, async (browser) => {
      chromeVersion = browser.version();
      const context = await browser.newContext({ viewport: null });
      const page = await context.newPage();
      await page.goto(`${base}/`, { timeout: 30000 });
      fp = await fingerprintOf(page);

      await runCheck("local:user_agent", () => {
        assert(!/HeadlessChrome/i.test(fp.ua), `UA leaks HeadlessChrome: ${fp.ua}`);
        assert(/Chrome\/\d+/.test(fp.ua), `UA missing Chrome version: ${fp.ua}`);
        assert(!/\bElectron\b/i.test(fp.ua), "UA leaks Electron");
        return { ua: fp.ua };
      });

      await runCheck("local:webdriver", () => {
        assert(fp.webdriver !== true, `navigator.webdriver=${fp.webdriver}`);
        assert(fp.webdriverIn === false, `'webdriver' in navigator=${fp.webdriverIn}`);
        return { webdriver: fp.webdriver, present: fp.webdriverIn };
      });

      await runCheck("local:chrome_and_plugins", () => {
        assert(fp.chrome.includes("loadTimes"), "window.chrome missing loadTimes");
        assert(fp.plugins > 0, `navigator.plugins.length=${fp.plugins}`);
        assert(fp.mimeTypes > 0, `navigator.mimeTypes.length=${fp.mimeTypes}`);
        return { chrome: fp.chrome, plugins: fp.plugins, mimeTypes: fp.mimeTypes };
      });

      await runCheck("local:languages", () => {
        assert(JSON.stringify(fp.languages) === JSON.stringify(["en-US", "en"]), `languages=${JSON.stringify(fp.languages)}`);
        assert(fp.language === "en-US", `language=${fp.language}`);
        return { languages: fp.languages };
      });

      await runCheck("local:platform_hardware", () => {
        assert(fp.platform === expectedPlat, `platform=${fp.platform} expected ${expectedPlat}`);
        assert(fp.hardwareConcurrency === 8, `hardwareConcurrency=${fp.hardwareConcurrency}`);
        assert(fp.deviceMemory === 8, `deviceMemory=${fp.deviceMemory}`);
        return { platform: fp.platform, hardwareConcurrency: fp.hardwareConcurrency, deviceMemory: fp.deviceMemory };
      });

      await runCheck("local:screen_window", () => {
        assert(fp.screen[0] === 1920 && fp.screen[1] === 1080, `screen=${fp.screen.slice(0, 2)}`);
        assert(fp.screen[2] <= fp.screen[0] && fp.screen[3] <= fp.screen[1], `avail=${fp.screen.slice(2, 4)}`);
        assert(fp.screen[4] === 24, `colorDepth=${fp.screen[4]}`);
        assert(fp.window[2] >= fp.window[0], `outerWidth ${fp.window[2]} < innerWidth ${fp.window[0]}`);
        assert(fp.window[3] >= fp.window[1], `outerHeight ${fp.window[3]} < innerHeight ${fp.window[1]}`);
        return { screen: fp.screen, window: fp.window };
      });

      await runCheck("local:timezone", () => {
        assert(fp.timezone === "America/New_York", `timezone=${fp.timezone}`);
        return { timezone: fp.timezone };
      });

      await runCheck("local:client_hints", () => {
        assert(fp.uad, "navigator.userAgentData missing");
        assert(fp.uad.brands.some((b) => /Google Chrome/i.test(b.brand)), `brands=${JSON.stringify(fp.uad.brands)}`);
        assert(fp.uad.platform === expectedChPlatform(), `platform=${fp.uad.platform}`);
        assert(fp.uad.mobile === false, "mobile should be false");
        assert(fp.uad.high && /^\d+\.\d+\.\d+\.\d+$/.test(fp.uad.high.uaFullVersion), `uaFullVersion=${fp.uad.high?.uaFullVersion}`);
        assert(String(fp.uad.high.bitness) === (getPlatformKey() === "windows-x86" ? "32" : "64"), `bitness=${fp.uad.high.bitness}`);
        return fp.uad;
      });

      await runCheck("local:webgl", () => {
        assert(fp.webgl && !fp.webgl.error, `webgl=${JSON.stringify(fp.webgl)}`);
        const expected = webglPresetFor(getPlatformKey(), userId);
        assert(fp.webgl.vendor === expected.vendor && fp.webgl.renderer === expected.renderer, `GPU ${fp.webgl.vendor} / ${fp.webgl.renderer}, expected preset ${expected.renderer}`);
        assert(fp.webgl.workerRenderer === fp.webgl.renderer, `worker renderer ${fp.webgl.workerRenderer}`);
        assert(fp.webgl.maxTextureSize >= 16384, `MAX_TEXTURE_SIZE=${fp.webgl.maxTextureSize} (software renderer limit)`);
        return fp.webgl;
      });

      await runCheck("local:canvas_stable", () => {
        assert(fp.canvasHash && fp.canvasHash.length > 100, "empty canvas fingerprint");
        return { length: fp.canvasHash.length };
      });

      await runCheck("local:audio_stable", () => {
        assert(fp.audioHash && !fp.audioHash.startsWith("err:"), `audio=${fp.audioHash}`);
        return { hash: fp.audioHash };
      });

      await runCheck("local:headers", async () => {
        const hp = await context.newPage();
        await hp.goto(`${base}/headers`, { timeout: 30000 });
        const headers = JSON.parse(await hp.locator("body").innerText());
        await hp.close();
        assert(headers["user-agent"] === fp.ua, `header UA mismatch: ${headers["user-agent"]}`);
        assert(/^en-US,en;q=0\.9/i.test(headers["accept-language"] || ""), `accept-language=${headers["accept-language"]}`);
        assert(!/HeadlessChrome/i.test(headers["user-agent"]), "header UA leaks HeadlessChrome");
        return {
          "user-agent": headers["user-agent"],
          "accept-language": headers["accept-language"],
          "sec-ch-ua": headers["sec-ch-ua"],
          "sec-ch-ua-platform": headers["sec-ch-ua-platform"],
        };
      });

      await runCheck("local:humanize", async () => {
        await page.click("#btn");
        await page.fill("#inp", "hello micry");
        const state = await page.evaluate(() => ({
          clicked: window.__clicked === true,
          value: document.querySelector("#inp")?.value,
          ...window.__ev,
        }));
        assert(state.clicked, "humanized click did not fire");
        assert(state.value === "hello micry", `humanized fill value=${state.value}`);
        // Playwright's own click moves the mouse once and its fill sends no keys.
        assert(state.moves > 3, `only ${state.moves} trusted mousemove events: click was not humanized`);
        assert(state.keys >= "hello micry".length, `only ${state.keys} trusted keydown events: fill was not humanized`);

        // press focuses a button without clicking it: one activation, not two.
        await page.press("#cnt", "Enter");
        const count = await page.evaluate(() => window.__count);
        assert(count === 1, `press Enter on a button activated it ${count} times`);
        // history.replaceState while typing keeps the element ids of the running action.
        await page.fill("#q", "xyz");
        const q = await page.inputValue("#q");
        assert(q === "xyz", `fill with replaceState value=${q}`);
        // Characters without a key (tab) are inserted as text.
        await page.fill("#ta", "a\tb");
        const ta = await page.inputValue("#ta");
        assert(ta === "a\tb", `fill with a tab value=${JSON.stringify(ta)}`);
        return { ...state, count };
      });
    });

    await runCheck("local:canvas_seed_changes", async () => {
      const otherUser = Buffer.from("fedcba9876543210").toString("base64url");
      let otherFp;
      await withBrowser({ ...commonOptions, humanize: false, fingerprint: { ...commonOptions.fingerprint, userId: otherUser, canvasMark: "seed-b" } }, async (browser) => {
        const page = await browser.newPage();
        await page.goto(`${base}/`, { timeout: 30000 });
        otherFp = await fingerprintOf(page);
      });
      assert(otherFp.canvasHash !== fp.canvasHash, "canvas fingerprint did not change with userId/CanvasMark");
      return { same: false };
    });
  } finally {
    server.close();
  }
  return { chromeVersion, fp };
}

const LIVE = { headless: true, locale: "en-US", timezone: "Europe/Chisinau" };

// bot-detector.rebrowser.net tests that must pass. runtimeEnableLeak stays red:
// Playwright needs CDP Runtime.enable, and Chrome then serializes console arguments.
const REBROWSER_REQUIRED = [
  "navigatorWebdriver",
  "viewport",
  "pwInitScripts",
  "platformMismatch",
  "mobileEmulation",
  "popupBlocking",
  "ipcFloodingProtection",
  "cdpBindingGlobals",
  "headless",
  "workerConsistency",
  "nativeTampering",
  "storagePartitioning",
];

async function runLiveChecks() {
  await runCheck("site:bot.incolumitas.com", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://bot.incolumitas.com/", { waitUntil: "load", timeout: 60000 });
        await page.waitForFunction(() => window.old_results && window.new_results, null, { timeout: 15000 });
        const results = await page.evaluate(() => ({ old: window.old_results, new: window.new_results }));
        const fails = [
          ...Object.entries(results.old?.intoli || {}).filter(([, v]) => v !== "OK").map(([k]) => `intoli.${k}`),
          ...Object.entries(results.old?.fpscanner || {}).filter(([, v]) => v !== "OK").map(([k]) => `fpscanner.${k}`),
          ...Object.entries(results.new || {}).filter(([, v]) => v !== "OK").map(([k]) => `new.${k}`),
        ];
        assert(fails.length === 0, `unexpected fails: ${fails.join(", ")}`);
        return { fails };
      })
    )
  );

  await runCheck("site:browserscan.net", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://browserscan.net/bot-detection", { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForFunction(() => /Test Results:\s*Normal/i.test(document.body.innerText), null, { timeout: 25000 }).catch(() => {});
        const text = await page.evaluate(() => document.body.innerText);
        const result = text.match(/Test Results:\s*([A-Za-z ]+)/i)?.[1]?.trim() ?? "";
        assert(/Normal/i.test(result), `browserscan result=${result}`);
        assert(!/Detected|Abnormal/i.test(result), `browserscan result=${result}`);
        return { result };
      })
    )
  );

  await runCheck("site:bot.sannysoft.com", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://bot.sannysoft.com/", { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForFunction(() => document.querySelectorAll("table tr").length > 10, null, { timeout: 20000 });
        await page.waitForTimeout(3000);
        const rows = await page.evaluate(() =>
          [...document.querySelectorAll("table tr")]
            .map((tr) => [...tr.querySelectorAll("td,th")].map((td) => td.innerText.trim()))
            .filter((r) => r.length)
        );
        const failed = rows.filter((r) => r.some((c) => /failed/i.test(c)));
        assert(failed.length === 0, `failed rows: ${JSON.stringify(failed.slice(0, 5))}`);
        const webdriverRow = rows.find((r) => r.some((c) => /^WebDriver\b/i.test(c)));
        assert(webdriverRow && webdriverRow.some((c) => /passed/i.test(c)), `webdriver row: ${JSON.stringify(webdriverRow)}`);
        return { rows: rows.length, webdriverRow };
      })
    )
  );

  await runCheck("site:deviceandbrowserinfo.com", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://deviceandbrowserinfo.com/are_you_a_bot", { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForFunction(() => /"isBot"/.test(document.body.innerText), null, { timeout: 20000 });
        await page.waitForTimeout(1500);
        const data = await page.evaluate(() => {
          const t = document.body.innerText;
          const i = t.indexOf("{");
          const j = t.lastIndexOf("}");
          try {
            return JSON.parse(t.slice(i, j + 1));
          } catch {
            return null;
          }
        });
        assert(data && data.details, "could not parse detection JSON");
        const unexpected = Object.entries(data.details)
          .filter(([, v]) => v === true)
          .map(([k]) => k);
        assert(unexpected.length === 0, `unexpected signals: ${unexpected.join(", ")}`);
        assert(data.isBot === false, `isBot=true signals=${unexpected.join(", ")}`);
        return { isBot: data.isBot, details: data.details };
      })
    )
  );

  await runCheck("site:bot-detector.rebrowser.net", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://bot-detector.rebrowser.net/", { waitUntil: "load", timeout: 60000 });
        await page.waitForTimeout(5000);
        // Read through the locator: document.getElementById('detections-json') from a
        // page script is itself one of the tests (sourceUrlLeak).
        const detections = JSON.parse(await page.locator("#detections-json").evaluate((e) => ("value" in e ? e.value : e.textContent)));
        const red = detections.filter((d) => d.rating > 0).map((d) => d.type);
        const ran = new Set(detections.map((d) => d.type));
        const missing = REBROWSER_REQUIRED.filter((t) => !ran.has(t));
        const failed = red.filter((t) => REBROWSER_REQUIRED.includes(t));
        assert(missing.length === 0, `tests did not run: ${missing.join(", ")}`);
        assert(failed.length === 0, `detected: ${failed.join(", ")}`);
        return { red };
      })
    )
  );

  await runCheck("site:fingerprintjs.github.io/BotD", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://fingerprintjs.github.io/BotD/main/", { waitUntil: "load", timeout: 60000 });
        await page.waitForFunction(() => /Detection result:/.test(document.body.innerText), null, { timeout: 20000 });
        const text = await page.evaluate(() => document.body.innerText);
        const result = text.split("Detection result:")[1]?.match(/\{[^}]*\}/)?.[0];
        assert(result, "BotD result not found");
        const parsed = JSON.parse(result);
        assert(parsed.bot === false, `BotD result=${result.replace(/\s+/g, " ")}`);
        return parsed;
      })
    )
  );

  await runCheck("site:creepjs", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://abrahamjuliot.github.io/creepjs/", { waitUntil: "load", timeout: 60000 });
        await page.waitForFunction(() => /\d+% stealth/.test(document.body.innerText), null, { timeout: 30000 });
        const text = await page.evaluate(() => document.body.innerText);
        const pct = (label) => Number(text.match(new RegExp(`(\\d+)% ${label}\\b`))?.[1]);
        const scores = { likeHeadless: pct("like headless"), headless: pct("headless"), stealth: pct("stealth") };
        assert(scores.headless === 0, `CreepJS headless=${scores.headless}%`);
        assert(scores.stealth === 0, `CreepJS stealth=${scores.stealth}%`);
        return scores;
      })
    )
  );

  await runCheck(
    "site:demo.fingerprint.com",
    () =>
      withPage(LIVE, async ({ page }) => {
        let flightStatus = 0;
        page.on("response", (r) => {
          if (r.url().includes("/api/flights")) flightStatus = r.status();
        });
        await page.goto("https://demo.fingerprint.com/web-scraping", { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(4000);
        await page.getByRole("button", { name: "Search" }).click({ timeout: 10000 });
        for (let i = 0; i < 10 && !flightStatus; i++) await page.waitForTimeout(1000);
        assert(flightStatus === 200, `flights API status=${flightStatus || "none"} (bot detection blocked)`);
        return { status: flightStatus };
      }),
    { blocking: false }
  );

  await runCheck(
    "site:fingerprint-scan.com",
    () =>
      withRetry(() =>
        withPage(LIVE, async ({ page }) => {
          await page.goto("https://fingerprint-scan.com/", { waitUntil: "load", timeout: 60000 });
          await page.waitForFunction(() => /Fingerprint collected successfully/.test(document.body.innerText), null, { timeout: 40000 });
          await page.waitForTimeout(1500);
          const text = await page.evaluate(() => document.body.innerText);
          const score = Number(text.match(/Bot score\s+(\d+)\s*\/100/)?.[1]);
          assert(Number.isFinite(score), "bot score not found");
          assert(score < 50, `bot score=${score}/100`);
          return { score };
        })
      ),
    { blocking: false }
  );

  await runCheck("captcha:recaptcha_v3", () =>
    withRetry(() =>
      withPage(LIVE, async ({ page }) => {
        await page.goto("https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php", {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
        let score = null;
        for (let i = 0; i < 20; i++) {
          await page.waitForTimeout(1000);
          const text = await page.evaluate(() => document.body.innerText);
          const m = text.match(/score[:\s]+([0-9.]+)/i) || text.match(/"score"\s*:\s*([0-9.]+)/) || text.match(/The score is\s*([0-9.]+)/i);
          if (m) {
            score = Number(m[1]);
            break;
          }
        }
        assert(score !== null, "reCAPTCHA v3 score not found");
        assert(score >= 0.7, `reCAPTCHA v3 score=${score} < 0.7`);
        return { score };
      })
    )
  );

  await runCheck("captcha:cloudflare_turnstile", () =>
    withRetry(() =>
      withPage({ ...LIVE, humanize: true }, async ({ page }) => {
        await page.goto("https://peak.fo/demo/cloudflare-turnstile", { waitUntil: "domcontentloaded", timeout: 60000 });
        await page.waitForTimeout(7000);
        let box = null;
        for (const frame of page.frames()) {
          if (!frame.url().includes("challenges.cloudflare.com")) continue;
          const fe = await frame.frameElement();
          box = await fe.boundingBox();
          if (box) break;
        }
        assert(box, "Turnstile iframe not found");
        await page.mouse.move(box.x + 10, box.y + 32);
        await page.mouse.down();
        await page.waitForTimeout(140);
        await page.mouse.up();
        let token = "";
        for (let i = 0; i < 15; i++) {
          await page.waitForTimeout(1000);
          token = await page.evaluate(() => {
            const el = document.querySelector("[name=cf-turnstile-response]");
            return el ? el.value : "";
          });
          if (token) break;
        }
        assert(token, "Turnstile token not received");
        return { tokenPrefix: token.slice(0, 20) };
      })
    )
  );
}

async function main() {
  const info = await binaryInfo();
  const platform = info.platform;
  let chromeVersion = info.version;
  let localResult = null;
  try {
    localResult = await runLocalChecks();
    if (localResult.chromeVersion) chromeVersion = localResult.chromeVersion;
  } catch (err) {
    record("local:launch", false, { error: String(err?.message ?? err).slice(0, 800) });
  }
  if (!quick) {
    await runLiveChecks();
  }
  const ok = checks.filter((c) => c.blocking).every((c) => c.ok);
  const result = {
    platform,
    ok,
    chrome_version: chromeVersion,
    started_at: startedAt,
    duration_ms: Date.now() - t0,
    binary_info: info,
    checks,
  };
  if (outputPath) {
    fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(result, null, 2) + "\n", "utf-8");
  }
  console.log(`\n${ok ? "OK" : "FAILED"} ${platform} ${chromeVersion ?? ""} (${result.duration_ms}ms)`);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
