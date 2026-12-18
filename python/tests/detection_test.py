"""Live detection runner for the Python wrapper.

Mirrors javascript/tests/detection.test.mjs: launches the real SunBrowser
binary and checks local fingerprint / humanize invariants, public bot-detection
sites (incolumitas, browserscan, sannysoft, deviceandbrowserinfo, rebrowser,
BotD, CreepJS, demo.fingerprint.com, fingerprint-scan.com) and captchas
(reCAPTCHA v3, Cloudflare Turnstile).

Usage: python tests/detection_test.py [--output result.json] [--quick]
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from micrybrowser import binary_info, launch
from micrybrowser.config import get_platform_key
from micrybrowser.sunbrowser import webgl_preset_for

CHECKS: list[dict[str, Any]] = []
STARTED_AT = datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
T0 = time.monotonic()


def record(name: str, ok: bool, details: dict[str, Any] | None = None, blocking: bool = True) -> None:
    entry: dict[str, Any] = {"name": name, "ok": bool(ok), "blocking": blocking}
    if details:
        entry["details"] = details
    CHECKS.append(entry)
    label = "PASS" if ok else ("FAIL" if blocking else "SOFT")
    extra = f": {details.get('error')}" if details and details.get("error") else ""
    print(f"{label} {name}{extra}")


def run_check(name: str, fn: Any, *, blocking: bool = True) -> bool:
    try:
        details = fn() or {}
        record(name, True, details, blocking)
        return True
    except Exception as exc:  # noqa: BLE001 - test runner records failures
        record(name, False, {"error": str(exc)[:500]}, blocking)
        return False


def assert_true(condition: Any, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def with_retry(fn: Any, attempts: int = 2) -> Any:
    """External sites hiccup: give each live check a second attempt."""
    last: Exception | None = None
    for _ in range(attempts):
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise last or AssertionError("failed")


def expected_platform() -> str:
    return "Win32" if sys.platform.startswith("win") else "Linux x86_64"


def expected_ch_platform() -> str:
    return "Windows" if sys.platform.startswith("win") else "Linux"


class LocalHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/headers":
            body = json.dumps({k.lower(): v for k, v in self.headers.items()}).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        html = (
            "<!doctype html><html><head><title>micry local</title></head><body>"
            '<button id="btn" onclick="window.__clicked=true">Click me</button>'
            '<input id="inp" />'
            '<button id="cnt" onclick="window.__count=(window.__count||0)+1">Count</button>'
            "<input id=\"q\" oninput=\"history.replaceState(null,'','?q='+encodeURIComponent(this.value))\" />"
            '<textarea id="ta"></textarea>'
            "<script>window.__ev = { moves: 0, keys: 0 };"
            'addEventListener("mousemove", (e) => { if (e.isTrusted) window.__ev.moves++; }, true);'
            'addEventListener("keydown", (e) => { if (e.isTrusted) window.__ev.keys++; }, true);</script>'
            "</body></html>"
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)


def start_local_server() -> tuple[ThreadingHTTPServer, int]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), LocalHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


FP_JS = """async () => {
  const canvasHash = (() => {
    const c = document.createElement("canvas");
    c.width = 220; c.height = 60;
    const x = c.getContext("2d");
    x.textBaseline = "top";
    x.font = "16px Arial";
    x.fillStyle = "#123456";
    x.fillRect(0, 0, 220, 60);
    x.fillStyle = "#fedcba";
    x.fillText("micrybrowser canvas \\u2603", 4, 8);
    return c.toDataURL();
  })();
  const webgl = await (async () => {
    try {
      const c = document.createElement("canvas");
      const g = c.getContext("webgl");
      const e = g && g.getExtension("WEBGL_debug_renderer_info");
      if (!e) return null;
      const workerRenderer = await new Promise((resolve) => {
        const src = "const g=new OffscreenCanvas(1,1).getContext('webgl');const e=g&&g.getExtension('WEBGL_debug_renderer_info');postMessage(e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null)";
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
    } catch (err) { return { error: String(err) }; }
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
    } catch (err) { return "err:" + String(err); }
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
}"""


def fingerprint_of(page: Any) -> dict[str, Any]:
    return page.evaluate(FP_JS)


def with_browser(options: dict[str, Any], fn: Any) -> Any:
    browser = launch(**options)
    try:
        return fn(browser)
    finally:
        try:
            browser.close()
        except Exception:  # noqa: BLE001
            pass


def with_page(options: dict[str, Any], fn: Any) -> Any:
    def run(browser: Any) -> Any:
        context = browser.new_context(no_viewport=True)
        page = context.new_page()
        return fn(page)

    return with_browser(options, run)


def browser_version(browser: Any) -> str | None:
    version = getattr(browser, "version", None)
    if callable(version):
        try:
            version = version()
        except Exception:  # noqa: BLE001
            return None
    return str(version) if version else None


def run_local_checks() -> tuple[str | None, dict[str, Any]]:
    server, port = start_local_server()
    base = f"http://127.0.0.1:{port}"
    user_id = base64.urlsafe_b64encode(b"0123456789abcdef").decode().rstrip("=")
    plat = expected_platform()
    common: dict[str, Any] = {
        "headless": True,
        "locale": "en-US",
        "languages": ["en-US", "en"],
        "timezone": "America/New_York",
        "humanize": True,
        "fingerprint": {
            "user_id": user_id,
            "screen": [1920, 1080],
            "platform": plat,
            "hardware_concurrency": 8,
            "device_memory": 8,
            "canvas_mark": "seed-a",
            "webgl_mark": "seed-a",
        },
    }
    chrome_version: str | None = None
    fp: dict[str, Any] = {}
    try:
        def checks(browser: Any) -> None:
            nonlocal chrome_version, fp
            chrome_version = browser_version(browser)
            context = browser.new_context(no_viewport=True)
            page = context.new_page()
            page.goto(f"{base}/", timeout=30000)
            fp = fingerprint_of(page)

            def user_agent() -> dict[str, Any]:
                assert_true("headlesschrome" not in fp["ua"].lower(), f"UA leaks HeadlessChrome: {fp['ua']}")
                assert_true(bool(re.search(r"Chrome/\d+", fp["ua"])), f"UA missing Chrome version: {fp['ua']}")
                assert_true(not re.search(r"\bElectron\b", fp["ua"], re.I), "UA leaks Electron")
                return {"ua": fp["ua"]}

            run_check("local:user_agent", user_agent)

            def webdriver() -> dict[str, Any]:
                assert_true(fp["webdriver"] is not True, f"navigator.webdriver={fp['webdriver']}")
                assert_true(fp["webdriverIn"] is False, f"'webdriver' in navigator={fp['webdriverIn']}")
                return {"webdriver": fp["webdriver"], "present": fp["webdriverIn"]}

            run_check("local:webdriver", webdriver)

            def chrome_plugins() -> dict[str, Any]:
                assert_true("loadTimes" in fp["chrome"], "window.chrome missing loadTimes")
                assert_true(fp["plugins"] > 0, f"navigator.plugins.length={fp['plugins']}")
                assert_true(fp["mimeTypes"] > 0, f"navigator.mimeTypes.length={fp['mimeTypes']}")
                return {"chrome": fp["chrome"], "plugins": fp["plugins"], "mimeTypes": fp["mimeTypes"]}

            run_check("local:chrome_and_plugins", chrome_plugins)

            def languages() -> dict[str, Any]:
                assert_true(fp["languages"] == ["en-US", "en"], f"languages={fp['languages']}")
                assert_true(fp["language"] == "en-US", f"language={fp['language']}")
                return {"languages": fp["languages"]}

            run_check("local:languages", languages)

            def platform_hardware() -> dict[str, Any]:
                assert_true(fp["platform"] == plat, f"platform={fp['platform']} expected {plat}")
                assert_true(fp["hardwareConcurrency"] == 8, f"hardwareConcurrency={fp['hardwareConcurrency']}")
                assert_true(fp["deviceMemory"] == 8, f"deviceMemory={fp['deviceMemory']}")
                return {
                    "platform": fp["platform"],
                    "hardwareConcurrency": fp["hardwareConcurrency"],
                    "deviceMemory": fp["deviceMemory"],
                }

            run_check("local:platform_hardware", platform_hardware)

            def screen_window() -> dict[str, Any]:
                assert_true(fp["screen"][0] == 1920 and fp["screen"][1] == 1080, f"screen={fp['screen'][:2]}")
                assert_true(fp["screen"][2] <= fp["screen"][0] and fp["screen"][3] <= fp["screen"][1], f"avail={fp['screen'][2:4]}")
                assert_true(fp["screen"][4] == 24, f"colorDepth={fp['screen'][4]}")
                assert_true(fp["window"][2] >= fp["window"][0], f"outerWidth {fp['window'][2]} < innerWidth {fp['window'][0]}")
                assert_true(fp["window"][3] >= fp["window"][1], f"outerHeight {fp['window'][3]} < innerHeight {fp['window'][1]}")
                return {"screen": fp["screen"], "window": fp["window"]}

            run_check("local:screen_window", screen_window)

            def timezone_check() -> dict[str, Any]:
                assert_true(fp["timezone"] == "America/New_York", f"timezone={fp['timezone']}")
                return {"timezone": fp["timezone"]}

            run_check("local:timezone", timezone_check)

            def client_hints() -> dict[str, Any]:
                uad = fp["uad"]
                assert_true(uad, "navigator.userAgentData missing")
                assert_true(any(re.search("Google Chrome", b["brand"], re.I) for b in uad["brands"]), f"brands={uad['brands']}")
                assert_true(uad["platform"] == expected_ch_platform(), f"platform={uad['platform']}")
                assert_true(uad["mobile"] is False, "mobile should be false")
                assert_true(re.match(r"^\d+\.\d+\.\d+\.\d+$", uad["high"]["uaFullVersion"] or ""), f"uaFullVersion={uad['high'].get('uaFullVersion')}")
                assert_true(str(uad["high"]["bitness"]) == ("32" if get_platform_key() == "windows-x86" else "64"), f"bitness={uad['high']['bitness']}")
                return uad

            run_check("local:client_hints", client_hints)

            def webgl_check() -> dict[str, Any]:
                webgl = fp["webgl"]
                assert_true(webgl and not webgl.get("error"), f"webgl={webgl}")
                expected = webgl_preset_for(get_platform_key(), user_id)
                assert_true(
                    webgl["vendor"] == expected["vendor"] and webgl["renderer"] == expected["renderer"],
                    f"GPU {webgl['vendor']} / {webgl['renderer']}, expected preset {expected['renderer']}",
                )
                assert_true(webgl["workerRenderer"] == webgl["renderer"], f"worker renderer {webgl['workerRenderer']}")
                assert_true(webgl["maxTextureSize"] >= 16384, f"MAX_TEXTURE_SIZE={webgl['maxTextureSize']} (software renderer limit)")
                return webgl

            run_check("local:webgl", webgl_check)

            run_check("local:canvas_stable", lambda: (assert_true(len(fp["canvasHash"]) > 100, "empty canvas fingerprint") or {"length": len(fp["canvasHash"])}))
            run_check("local:audio_stable", lambda: (assert_true(fp["audioHash"] and not fp["audioHash"].startswith("err:"), f"audio={fp['audioHash']}") or {"hash": fp["audioHash"]}))

            def headers_check() -> dict[str, Any]:
                hp = context.new_page()
                hp.goto(f"{base}/headers", timeout=30000)
                headers = json.loads(hp.locator("body").inner_text())
                hp.close()
                assert_true(headers.get("user-agent") == fp["ua"], f"header UA mismatch: {headers.get('user-agent')}")
                assert_true(bool(re.match(r"^en-US,en;q=0\.9", headers.get("accept-language", ""), re.I)), f"accept-language={headers.get('accept-language')}")
                assert_true("headlesschrome" not in headers.get("user-agent", "").lower(), "header UA leaks HeadlessChrome")
                return {
                    "user-agent": headers.get("user-agent"),
                    "accept-language": headers.get("accept-language"),
                    "sec-ch-ua": headers.get("sec-ch-ua"),
                    "sec-ch-ua-platform": headers.get("sec-ch-ua-platform"),
                }

            run_check("local:headers", headers_check)

            def humanize_check() -> dict[str, Any]:
                page.click("#btn")
                page.fill("#inp", "hello micry")
                state = page.evaluate(
                    "() => ({clicked: window.__clicked === true, value: document.querySelector('#inp')?.value, ...window.__ev})"
                )
                assert_true(state["clicked"], "humanized click did not fire")
                assert_true(state["value"] == "hello micry", f"humanized fill value={state['value']}")
                # Playwright's own click moves the mouse once and its fill sends no keys.
                assert_true(state["moves"] > 3, f"only {state['moves']} trusted mousemove events: click was not humanized")
                assert_true(state["keys"] >= len("hello micry"), f"only {state['keys']} trusted keydown events: fill was not humanized")

                # press focuses a button without clicking it: one activation, not two.
                page.press("#cnt", "Enter")
                count = page.evaluate("() => window.__count")
                assert_true(count == 1, f"press Enter on a button activated it {count} times")
                # history.replaceState while typing keeps the element ids of the running action.
                page.fill("#q", "xyz")
                q = page.input_value("#q")
                assert_true(q == "xyz", f"fill with replaceState value={q}")
                # Characters without a key (tab) are inserted as text.
                page.fill("#ta", "a\tb")
                ta = page.input_value("#ta")
                assert_true(ta == "a\tb", f"fill with a tab value={ta!r}")
                return {**state, "count": count}

            run_check("local:humanize", humanize_check)

        with_browser(common, checks)

        def canvas_seed() -> dict[str, Any]:
            other = base64.urlsafe_b64encode(b"fedcba9876543210").decode().rstrip("=")
            other_fp: dict[str, Any] = {}
            other_opts = {
                **common,
                "humanize": False,
                "fingerprint": {**common["fingerprint"], "user_id": other, "canvas_mark": "seed-b"},
            }

            def run(browser: Any) -> None:
                nonlocal other_fp
                page = browser.new_page()
                page.goto(f"{base}/", timeout=30000)
                other_fp = fingerprint_of(page)

            with_browser(other_opts, run)
            assert_true(other_fp.get("canvasHash") != fp.get("canvasHash"), "canvas fingerprint did not change with userId/CanvasMark")
            return {"same": False}

        run_check("local:canvas_seed_changes", canvas_seed)
    finally:
        server.shutdown()
        server.server_close()
    return chrome_version, fp


LIVE: dict[str, Any] = {"headless": True, "locale": "en-US", "timezone": "Europe/Chisinau"}

# bot-detector.rebrowser.net tests that must pass. runtimeEnableLeak stays red:
# Playwright needs CDP Runtime.enable, and Chrome then serializes console arguments.
REBROWSER_REQUIRED = [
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
]


def live(run: Any, options: dict[str, Any] | None = None) -> Any:
    return lambda: with_retry(lambda: with_page(options or LIVE, run))


def run_live_checks() -> None:
    def bot_incolumitas(page: Any) -> dict[str, Any]:
        page.goto("https://bot.incolumitas.com/", wait_until="load", timeout=60000)
        page.wait_for_function("() => window.old_results && window.new_results", timeout=15000)
        results = page.evaluate("() => ({old: window.old_results, new: window.new_results})")
        fails = [
            f"intoli.{k}" for k, v in (results["old"].get("intoli") or {}).items() if v != "OK"
        ] + [
            f"fpscanner.{k}" for k, v in (results["old"].get("fpscanner") or {}).items() if v != "OK"
        ] + [
            f"new.{k}" for k, v in (results.get("new") or {}).items() if v != "OK"
        ]
        assert_true(not fails, f"unexpected fails: {', '.join(fails)}")
        return {"fails": fails}

    run_check("site:bot.incolumitas.com", live(bot_incolumitas))

    def browserscan(page: Any) -> dict[str, Any]:
        page.goto("https://browserscan.net/bot-detection", wait_until="domcontentloaded", timeout=60000)
        try:
            page.wait_for_function("() => /Test Results:\\s*Normal/i.test(document.body.innerText)", timeout=25000)
        except Exception:  # noqa: BLE001
            pass
        text = page.evaluate("() => document.body.innerText")
        match = re.search(r"Test Results:\s*([A-Za-z ]+)", text, re.I)
        result = match.group(1).strip() if match else ""
        assert_true("normal" in result.lower(), f"browserscan result={result}")
        assert_true(not re.search("Detected|Abnormal", result, re.I), f"browserscan result={result}")
        return {"result": result}

    run_check("site:browserscan.net", live(browserscan))

    def sannysoft(page: Any) -> dict[str, Any]:
        page.goto("https://bot.sannysoft.com/", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function("() => document.querySelectorAll('table tr').length > 10", timeout=20000)
        page.wait_for_timeout(3000)
        rows = page.evaluate(
            "() => [...document.querySelectorAll('table tr')].map(tr => [...tr.querySelectorAll('td,th')].map(td => td.innerText.trim())).filter(r => r.length)"
        )
        failed = [r for r in rows if any(re.search("failed", c, re.I) for c in r)]
        assert_true(not failed, f"failed rows: {failed[:5]}")
        wd = next((r for r in rows if any(re.match(r"^WebDriver\b", c, re.I) for c in r)), None)
        assert_true(wd and any(re.search("passed", c, re.I) for c in wd), f"webdriver row: {wd}")
        return {"rows": len(rows), "webdriverRow": wd}

    run_check("site:bot.sannysoft.com", live(sannysoft))

    def deviceandbrowserinfo(page: Any) -> dict[str, Any]:
        page.goto("https://deviceandbrowserinfo.com/are_you_a_bot", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_function('() => /"isBot"/.test(document.body.innerText)', timeout=20000)
        page.wait_for_timeout(1500)
        data = page.evaluate(
            """() => { const t = document.body.innerText; const i = t.indexOf('{'); const j = t.lastIndexOf('}'); try { return JSON.parse(t.slice(i, j + 1)); } catch { return null; } }"""
        )
        assert_true(data and data.get("details"), "could not parse detection JSON")
        unexpected = [k for k, v in data["details"].items() if v is True]
        assert_true(not unexpected, f"unexpected signals: {', '.join(unexpected)}")
        assert_true(data.get("isBot") is False, f"isBot=true signals={', '.join(unexpected)}")
        return {"isBot": data.get("isBot"), "details": data["details"]}

    run_check("site:deviceandbrowserinfo.com", live(deviceandbrowserinfo))

    def rebrowser(page: Any) -> dict[str, Any]:
        page.goto("https://bot-detector.rebrowser.net/", wait_until="load", timeout=60000)
        page.wait_for_timeout(5000)
        # Read through the locator: document.getElementById('detections-json') from a
        # page script is itself one of the tests (sourceUrlLeak).
        detections = json.loads(
            page.locator("#detections-json").evaluate("e => ('value' in e ? e.value : e.textContent)")
        )
        red = [d["type"] for d in detections if d.get("rating", 0) > 0]
        ran = {d["type"] for d in detections}
        missing = [t for t in REBROWSER_REQUIRED if t not in ran]
        failed = [t for t in red if t in REBROWSER_REQUIRED]
        assert_true(not missing, f"tests did not run: {', '.join(missing)}")
        assert_true(not failed, f"detected: {', '.join(failed)}")
        return {"red": red}

    run_check("site:bot-detector.rebrowser.net", live(rebrowser))

    def botd(page: Any) -> dict[str, Any]:
        page.goto("https://fingerprintjs.github.io/BotD/main/", wait_until="load", timeout=60000)
        page.wait_for_function("() => /Detection result:/.test(document.body.innerText)", timeout=20000)
        text = page.evaluate("() => document.body.innerText")
        match = re.search(r"\{[^}]*\}", text.split("Detection result:", 1)[-1])
        assert_true(match, "BotD result not found")
        result = json.loads(match.group(0))
        assert_true(result.get("bot") is False, f"BotD result={result}")
        return result

    run_check("site:fingerprintjs.github.io/BotD", live(botd))

    def creepjs(page: Any) -> dict[str, Any]:
        page.goto("https://abrahamjuliot.github.io/creepjs/", wait_until="load", timeout=60000)
        page.wait_for_function("() => /\\d+% stealth/.test(document.body.innerText)", timeout=30000)
        text = page.evaluate("() => document.body.innerText")

        def pct(label: str) -> int | None:
            match = re.search(rf"(\d+)% {label}\b", text)
            return int(match.group(1)) if match else None

        scores = {"likeHeadless": pct("like headless"), "headless": pct("headless"), "stealth": pct("stealth")}
        assert_true(scores["headless"] == 0, f"CreepJS headless={scores['headless']}%")
        assert_true(scores["stealth"] == 0, f"CreepJS stealth={scores['stealth']}%")
        return scores

    run_check("site:creepjs", live(creepjs))

    def fingerprint_demo(page: Any) -> dict[str, Any]:
        page.goto("https://demo.fingerprint.com/web-scraping", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(4000)
        status = 0
        try:
            with page.expect_response(lambda r: "/api/flights" in r.url, timeout=20000) as resp_info:
                page.get_by_role("button", name="Search").click(timeout=10000)
            status = resp_info.value.status
        except Exception:  # noqa: BLE001
            status = 0
        assert_true(status == 200, f"flights API status={status or 'none'} (bot detection blocked)")
        return {"status": status}

    run_check("site:demo.fingerprint.com", lambda: with_page(LIVE, fingerprint_demo), blocking=False)

    def fingerprint_scan(page: Any) -> dict[str, Any]:
        page.goto("https://fingerprint-scan.com/", wait_until="load", timeout=60000)
        page.wait_for_function("() => /Fingerprint collected successfully/.test(document.body.innerText)", timeout=40000)
        page.wait_for_timeout(1500)
        text = page.evaluate("() => document.body.innerText")
        match = re.search(r"Bot score\s+(\d+)\s*/100", text)
        assert_true(match, "bot score not found")
        score = int(match.group(1))
        assert_true(score < 50, f"bot score={score}/100")
        return {"score": score}

    run_check("site:fingerprint-scan.com", live(fingerprint_scan), blocking=False)

    def recaptcha_v3(page: Any) -> dict[str, Any]:
        page.goto("https://recaptcha-demo.appspot.com/recaptcha-v3-request-scores.php", wait_until="domcontentloaded", timeout=60000)
        score: float | None = None
        for _ in range(20):
            page.wait_for_timeout(1000)
            text = page.evaluate("() => document.body.innerText")
            match = (
                re.search(r"score[:\s]+([0-9.]+)", text, re.I)
                or re.search(r'"score"\s*:\s*([0-9.]+)', text)
                or re.search(r"The score is\s*([0-9.]+)", text, re.I)
            )
            if match:
                score = float(match.group(1))
                break
        assert_true(score is not None, "reCAPTCHA v3 score not found")
        assert_true(score >= 0.7, f"reCAPTCHA v3 score={score} < 0.7")
        return {"score": score}

    run_check("captcha:recaptcha_v3", live(recaptcha_v3))

    def turnstile(page: Any) -> dict[str, Any]:
        page.goto("https://peak.fo/demo/cloudflare-turnstile", wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(7000)
        box = None
        for frame in page.frames:
            if "challenges.cloudflare.com" not in frame.url:
                continue
            box = frame.frame_element().bounding_box()
            if box:
                break
        assert_true(box, "Turnstile iframe not found")
        page.mouse.move(box["x"] + 10, box["y"] + 32)
        page.mouse.down()
        page.wait_for_timeout(140)
        page.mouse.up()
        token = ""
        for _ in range(15):
            page.wait_for_timeout(1000)
            token = page.evaluate(
                "() => { const el = document.querySelector('[name=cf-turnstile-response]'); return el ? el.value : ''; }"
            )
            if token:
                break
        assert_true(token, "Turnstile token not received")
        return {"tokenPrefix": token[:20]}

    run_check("captcha:cloudflare_turnstile", live(turnstile, {**LIVE, "humanize": True}))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output")
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()

    info = binary_info()
    platform = info["platform"]
    chrome_version = info.get("version")
    try:
        version, _fp = run_local_checks()
        if version:
            chrome_version = version
    except Exception as exc:  # noqa: BLE001
        record("local:launch", False, {"error": str(exc)[:800]})
    if not args.quick:
        run_live_checks()

    ok = all(c["ok"] for c in CHECKS if c["blocking"])
    result = {
        "platform": platform,
        "ok": ok,
        "chrome_version": chrome_version,
        "started_at": STARTED_AT,
        "duration_ms": int((time.monotonic() - T0) * 1000),
        "binary_info": info,
        "checks": CHECKS,
    }
    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"\n{'OK' if ok else 'FAILED'} {platform} {chrome_version or ''} ({result['duration_ms']}ms)")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
