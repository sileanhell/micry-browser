import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getPlatformKey, getExecutableRelativePath } from "../dist/config.js";

import {
  binaryInfo,
  buildAcceptLanguage,
  buildUserAgent,
  customBase64Decode,
  customBase64Encode,
  loadManifest,
  resolveFingerprint,
  resolveLanguages,
  resolveBinary,
  selectEntry,
} from "../dist/index.js";
import { normalizeProxy } from "../dist/proxy.js";
import { mergeArgs } from "../dist/sunbrowser.js";
import { extractZip } from "../dist/zip.js";
import { resolveConfig } from "../dist/human/config.js";

test("custom base64 round-trips JSON and uses SunBrowser alphabet", () => {
  const input = JSON.stringify({ UserId: "abc+/=", ScreenSize: "1920,1080" });
  const encoded = customBase64Encode(input);
  assert.equal(customBase64Decode(encoded), input);
  assert.ok(!encoded.includes("+"));
  assert.ok(!encoded.includes("/"));
});

test("user agent and accept-language derive from platform/locale", () => {
  assert.match(buildUserAgent("windows-x64", "158.0.8127.37"), /Windows NT 10\.0; Win64; x64.*Chrome\/158\.0\.0\.0/);
  assert.match(buildUserAgent("linux-x64", "158.0.8127.37"), /X11; Linux x86_64/);
  assert.equal(buildAcceptLanguage(["en-US", "en"]), "en-US,en;q=0.9");
  assert.deepEqual(resolveLanguages({ locale: "de-DE" }), ["de-DE", "de"]);
  assert.deepEqual(resolveLanguages({ languages: ["fr-FR", "fr"] }), ["fr-FR", "fr"]);
});

test("fingerprint resolution fills coherent defaults and derives marks from userId", () => {
  const userId = Buffer.from("0123456789abcdef").toString("base64url");
  const fp = resolveFingerprint(
    {
      fingerprint: {
        userId,
        screen: [1600, 900],
        hardwareConcurrency: 8,
        deviceMemory: 8,
        platform: "Win32",
      },
    },
    "windows-x64",
    "158.0.8127.37"
  );
  assert.equal(fp.userId, userId);
  assert.deepEqual(fp.screen, [1600, 900]);
  assert.equal(fp.platform, "Win32");
  assert.equal(fp.hardwareConcurrency, 8);
  assert.equal(fp.deviceMemory, 8);
  assert.equal(fp.canvasMark, userId);
  assert.equal(fp.webglMark, userId);
  assert.equal(fp.clientHints.platform, "Windows");
  assert.equal(fp.clientHints.uaFullVersion, "158.0.8127.37");
  assert.equal(fp.clientHints.bitness, "64");
  assert.equal(fp.automationControlled, undefined);
});

test("persistent profile keeps fingerprint identity across launches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-profile-"));
  try {
    const first = resolveFingerprint({}, "windows-x64", "158.0.8127.37", dir);
    const second = resolveFingerprint({}, "windows-x64", "158.0.8127.37", dir);
    assert.equal(first.userId, second.userId);
    assert.deepEqual(first.screen, second.screen);
    assert.equal(first.hardwareConcurrency, second.hardwareConcurrency);
    assert.equal(first.clientRectFp, second.clientRectFp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled manifest pins a complete build for every platform", async () => {
  const manifest = await loadManifest();
  assert.equal(manifest.schema, 1);
  for (const platform of ["windows-x64", "windows-x86", "linux-x64"]) {
    const entry = selectEntry(manifest, platform);
    assert.match(entry.kernel, /^\d+$/);
    assert.match(entry.url, /\.zip$/);
    assert.match(entry.md5, /^[0-9a-f]{32}$/);
    assert.equal(entry.chrome_version?.split(".")[0], entry.kernel, `${platform} chrome_version`);
  }
  const entry = selectEntry(manifest, "windows-x64");
  assert.equal(selectEntry(manifest, "windows-x64", entry.kernel).release, entry.release);
  assert.throws(() => selectEntry(manifest, "windows-x64", "999"));
  assert.throws(() => selectEntry(manifest, "macos-arm64"));
});

test("binaryInfo reports cache state without downloading", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-info-"));
  try {
    const platform = getPlatformKey();
    const entry = selectEntry(await loadManifest(), platform);
    const info = await binaryInfo({ cacheDir: dir });
    assert.equal(info.platform, platform);
    assert.equal(info.kernel, entry.kernel);
    assert.equal(info.installed, false);
    assert.ok(info.binaryPath?.endsWith(getExecutableRelativePath(platform)));
    assert.equal(info.downloadUrl, entry.url);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloads default to .sunbrowser next to the entry script, not the working directory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-entry-"));
  try {
    const script = path.join(dir, "bot.mjs");
    const config = new URL("../dist/config.js", import.meta.url).href;
    fs.writeFileSync(script, `import { getCacheDir } from ${JSON.stringify(config)};\nconsole.log(getCacheDir());\n`);
    const env = { ...process.env };
    delete env.MICRYBROWSER_CACHE_DIR;
    const run = spawnSync(process.execPath, [script], { cwd: os.homedir(), env, encoding: "utf-8" });
    assert.equal(run.stdout.trim(), path.join(dir, ".sunbrowser"), run.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy normalization splits credentials", () => {
  const p = normalizeProxy("http://user:pass@proxy.example:8080");
  assert.equal(p.server, "http://proxy.example:8080");
  assert.equal(p.username, "user");
  assert.equal(p.password, "pass");
  const s = normalizeProxy({ server: "socks5://host:1080", bypass: ".google.com", username: "u", password: "p" });
  assert.equal(s.server, "socks5://host:1080");
  assert.equal(s.bypass, ".google.com");
});

/** Minimal stored (uncompressed) zip; `mode` is the POSIX file type + permissions. */
function storedZip(entries) {
  const parts = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data, mode = 0o100644 } of entries) {
    const nameBuf = Buffer.from(name);
    const body = Buffer.from(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, body);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}

test("zip extractor handles stored entries and paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-zip-"));
  try {
    const zipPath = path.join(dir, "test.zip");
    fs.writeFileSync(zipPath, storedZip([{ name: "a/hello.txt", data: "hello micrybrowser" }]));
    const out = path.join(dir, "out");
    await extractZip(zipPath, out);
    assert.equal(fs.readFileSync(path.join(out, "a", "hello.txt"), "utf-8"), "hello micrybrowser");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zip extractor rejects symlinks that point outside the target directory", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-zip-"));
  try {
    const zipPath = path.join(dir, "test.zip");
    fs.writeFileSync(zipPath, storedZip([{ name: "a/link", data: "../../outside", mode: 0o120777 }]));
    await assert.rejects(extractZip(zipPath, path.join(dir, "out")), /escapes the archive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("caller feature switches merge with ours instead of replacing them", () => {
  const args = mergeArgs(
    ["--disable-features=A,B,C", "--lang=en"],
    ["--disable-features=D", "--enable-features=B:p/1", "--lang=de", "about:blank"]
  );
  assert.deepEqual(args, ["--disable-features=A,C,D", "--lang=de", "--enable-features=B:p/1", "about:blank"]);
});

/** Cache dir + manifest pinning a one-file SunBrowser archive served from `url`. */
function fakeBuild(dir, url) {
  const platform = getPlatformKey();
  const exe = getExecutableRelativePath(platform).split(path.sep).join("/");
  const archive = storedZip([{ name: exe, data: "#!/bin/sh\n", mode: 0o100755 }]);
  const md5 = crypto.createHash("md5").update(archive).digest("hex");
  const manifestPath = path.join(dir, "manifest.json");
  const entry = { platform, system: "test", kernel: "1", release: "2", url, md5, chrome_version: "1.0.0.0" };
  fs.writeFileSync(manifestPath, JSON.stringify({ schema: 1, platforms: { [platform]: entry } }));
  const platformDir = path.join(dir, "browsers", platform);
  fs.mkdirSync(platformDir, { recursive: true });
  return { platform, archive, md5, manifestPath, platformDir, installDir: path.join(platformDir, "1-2") };
}

test("first install resumes a partial download, takes over a dead installer's lock and cleans up", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-install-"));
  const ranges = [];
  let archive = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range ?? null);
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(start ? 206 : 200, { "content-length": archive.length - start });
    res.end(archive.subarray(start));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const build = fakeBuild(dir, `http://127.0.0.1:${server.address().port}/build.zip`);
    archive = build.archive;
    const downloads = path.join(dir, "downloads");
    fs.mkdirSync(downloads);
    const half = Math.floor(archive.length / 2);
    fs.writeFileSync(path.join(downloads, `${build.md5}.zip.part`), archive.subarray(0, half));
    // Lock left behind by an installer that was killed (fresh heartbeat, dead pid).
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(`${build.installDir}.lock`, `${deadPid}@${os.hostname()}`);

    const { binaryPath } = await resolveBinary({ manifestPath: build.manifestPath, cacheDir: dir });

    assert.deepEqual(ranges, [`bytes=${half}-`]);
    assert.equal(binaryPath, path.join(build.installDir, getExecutableRelativePath(build.platform)));
    assert.equal(fs.readFileSync(binaryPath, "utf-8"), "#!/bin/sh\n");
    assert.deepEqual(fs.readdirSync(downloads), []);
    assert.deepEqual(fs.readdirSync(build.platformDir), ["1-2"]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a second installer waits for the lock holder instead of downloading", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-install-"));
  try {
    // Port 9 (discard) refuses connections: any download attempt would fail the test.
    const build = fakeBuild(dir, "http://127.0.0.1:9/build.zip");
    fs.writeFileSync(`${build.installDir}.lock`, `${process.pid}@${os.hostname()}`);
    const waiting = resolveBinary({ manifestPath: build.manifestPath, cacheDir: dir });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The lock holder finishes: binary first, marker last.
    const exe = path.join(build.installDir, getExecutableRelativePath(build.platform));
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(build.installDir, ".micrybrowser-complete"), build.md5);
    const { binaryPath } = await waiting;
    assert.equal(binaryPath, exe);
    assert.ok(fs.existsSync(`${build.installDir}.lock`), "the waiter must not touch the holder's lock");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("humanize presets resolve", () => {
  const cfg = resolveConfig("default");
  assert.ok(cfg.typing_delay > 0);
  const careful = resolveConfig("careful");
  assert.ok(careful.typing_delay >= cfg.typing_delay);
});

test("SunBrowser args override Playwright feature list without disabling MediaRouter", async () => {
  const { createSunBrowserPlan } = await import("../dist/sunbrowser.js");
  const plan = await createSunBrowserPlan({
    options: {},
    platform: "windows-x64",
    chromeVersion: "158.0.8127.37",
    headless: true,
  });
  try {
    const disabled = plan.args.find((arg) => arg.startsWith("--disable-features="));
    assert.ok(disabled, "missing --disable-features override");
    assert.ok(!disabled.includes("MediaRouter"), `MediaRouter must stay enabled: ${disabled}`);
    assert.ok(!plan.args.includes("--disable-blink-features=AutomationControlled"), "AutomationControlled flag breaks Turnstile");
  } finally {
    await plan.cleanup();
  }
});

test("profiles report a real platform GPU through WebGLFP unless webgl is native", async () => {
  const { createSunBrowserPlan, webglPresetFor } = await import("../dist/sunbrowser.js");
  const userId = Buffer.from("0123456789abcdef").toString("base64url");
  const webglConfigOf = async (fingerprint) => {
    const plan = await createSunBrowserPlan({
      options: { fingerprint: { userId, ...fingerprint } },
      platform: "linux-x64",
      chromeVersion: "158.0.8127.37",
      headless: true,
    });
    try {
      const encoded = plan.args.find((arg) => arg.startsWith("--extended-parameters=")).slice("--extended-parameters=".length);
      const file = JSON.parse(customBase64Decode(encoded)).WebGLFP;
      return file ? JSON.parse(fs.readFileSync(file, "utf-8")) : undefined;
    } finally {
      await plan.cleanup();
    }
  };

  // Same userId -> same GPU in the Python package (tests/test_unit.py).
  assert.equal(webglPresetFor("linux-x64", userId).renderer, "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)");
  assert.equal(webglPresetFor("windows-x64", userId).renderer, "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)");

  const config = await webglConfigOf({});
  assert.equal(config.UNMASKED_VENDOR_WEBGL, "Google Inc. (Intel)");
  assert.equal(config.UNMASKED_RENDERER_WEBGL, webglPresetFor("linux-x64", userId).renderer);
  assert.equal(config.MAX_TEXTURE_SIZE, 16384);
  assert.deepEqual(config.GPUAdapterInfo, { vendor: "intel", architecture: "gen-9" });

  const custom = await webglConfigOf({ webgl: { vendor: "Google Inc. (AMD)", renderer: "ANGLE (AMD, X, OpenGL 4.6)" } });
  assert.equal(custom.UNMASKED_RENDERER_WEBGL, "ANGLE (AMD, X, OpenGL 4.6)");
  assert.equal(custom.GPUAdapterInfo, undefined);

  assert.equal(await webglConfigOf({ webgl: "native" }), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "micry-webgl-"));
  try {
    const first = resolveFingerprint({ fingerprint: { webgl: "native" } }, "linux-x64", "158.0.8127.37", dir);
    const second = resolveFingerprint({}, "linux-x64", "158.0.8127.37", dir);
    assert.equal(first.webgl, undefined);
    assert.equal(second.webgl, undefined, "a native profile stays native");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Typist presses key names and inserts characters without a US-layout key", async () => {
  const { Typist } = await import("../dist/human/keyboard.js");
  const calls = [];
  const keys = {
    down: async (k) => calls.push(`down:${k}`),
    up: async (k) => calls.push(`up:${k}`),
    insertText: async (t) => calls.push(`text:${t}`),
    cdp: async (p) => calls.push(`cdp:${p.type}:${p.key}`),
  };
  const typist = new Typist(keys, resolveConfig("default"), 0);
  for (const ch of ["a", "Backspace", "\t", "é", "😀", "\n"]) await typist.key(ch);
  await typist.finish();
  const typed = calls.filter((c) => !c.startsWith("up:"));
  assert.deepEqual(typed, ["down:a", "down:Backspace", "text:\t", "text:é", "text:😀", "down:\n"]);
});
