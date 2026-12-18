import { expect, test } from "bun:test";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { BUNDLED_MANIFEST, getPlatformKey, getExecutableRelativePath } from "../src/config.js";
import { installBuild } from "../src/download.js";
import {
  binaryInfo,
  buildAcceptLanguage,
  buildUserAgent,
  customBase64Decode,
  customBase64Encode,
  resolveFingerprint,
  resolveLanguages,
} from "../src/index.js";
import { needsRelay, normalizeProxy, openTunnel, startProxyRelay } from "../src/proxy.js";
import { createSunBrowserPlan, mergeArgs, webglPresetFor } from "../src/sunbrowser.js";
import { extractZip } from "../src/zip.js";
import { resolveConfig } from "../src/human/config.js";
import { Typist } from "../src/human/keyboard.js";

/** Long-name real path: Windows runners report os.tmpdir() as an 8.3 short path (RUNNER~1). */
function tempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("custom base64 round-trips JSON and uses SunBrowser alphabet", () => {
  const input = JSON.stringify({ UserId: "abc+/=", ScreenSize: "1920,1080" });
  const encoded = customBase64Encode(input);
  expect(customBase64Decode(encoded)).toBe(input);
  expect(encoded).not.toContain("+");
  expect(encoded).not.toContain("/");
});

test("user agent and accept-language derive from platform/locale", () => {
  expect(buildUserAgent("windows-x64", "158.0.8127.37")).toMatch(/Windows NT 10\.0; Win64; x64.*Chrome\/158\.0\.0\.0/);
  expect(buildUserAgent("linux-x64", "158.0.8127.37")).toMatch(/X11; Linux x86_64/);
  expect(buildAcceptLanguage(["en-US", "en"])).toBe("en-US,en;q=0.9");
  expect(resolveLanguages({ locale: "de-DE" })).toEqual(["de-DE", "de"]);
  expect(resolveLanguages({ languages: ["fr-FR", "fr"] })).toEqual(["fr-FR", "fr"]);
});

test("fingerprint resolution fills coherent defaults and derives marks from userId", () => {
  const userId = Buffer.from("0123456789abcdef").toString("base64url");
  const fp = resolveFingerprint(
    { fingerprint: { userId, screen: [1600, 900], hardwareConcurrency: 8, deviceMemory: 8, platform: "Win32" } },
    "windows-x64",
    "158.0.8127.37"
  );
  expect(fp.userId).toBe(userId);
  expect(fp.screen).toEqual([1600, 900]);
  expect(fp.platform).toBe("Win32");
  expect(fp.hardwareConcurrency).toBe(8);
  expect(fp.deviceMemory).toBe(8);
  expect(fp.canvasMark).toBe(userId);
  expect(fp.webglMark).toBe(userId);
  expect(fp.clientHints.platform).toBe("Windows");
  expect(fp.clientHints.uaFullVersion).toBe("158.0.8127.37");
  expect(fp.clientHints.bitness).toBe("64");
  expect(fp.automationControlled).toBeUndefined();
});

test("persistent profile keeps fingerprint identity across launches", () => {
  const dir = tempDir("micry-profile-");
  try {
    const first = resolveFingerprint({}, "windows-x64", "158.0.8127.37", dir);
    const second = resolveFingerprint({}, "windows-x64", "158.0.8127.37", dir);
    expect(second.userId).toBe(first.userId);
    expect(second.canvasMark).toBe(first.canvasMark);
    expect(second.audioFp).toBe(first.audioFp);
    expect(second.webglMark).toBe(first.webglMark);
    expect(second.webgl).toEqual(first.webgl);
    expect(second.screen).toEqual(first.screen);
    expect(second.hardwareConcurrency).toBe(first.hardwareConcurrency);
    expect(second.clientRectFp).toBe(first.clientRectFp);
    const custom = resolveFingerprint({ fingerprint: { userId: "custom-profile-id" } }, "windows-x64", "158.0.8127.37", dir);
    expect(custom.userId).toBe("custom-profile-id");
    expect(custom.canvasMark).toBe("custom-profile-id");
    expect(custom.webglMark).toBe("custom-profile-id");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled manifest pins a complete build for every platform", () => {
  expect(BUNDLED_MANIFEST.schema).toBe(1);
  for (const platform of ["windows-x64", "linux-x64"] as const) {
    const entry = BUNDLED_MANIFEST.platforms[platform];
    expect(entry.kernel).toMatch(/^\d+$/);
    expect(entry.url).toMatch(/\.zip$/);
    expect(entry.md5).toMatch(/^[0-9a-f]{32}$/);
    expect(entry.chrome_version?.split(".")[0]).toBe(entry.kernel);
  }
});

test("binaryInfo reports cache state without downloading", async () => {
  const dir = tempDir("micry-info-");
  try {
    const platform = getPlatformKey();
    const entry = BUNDLED_MANIFEST.platforms[platform];
    const info = await binaryInfo({ cacheDir: dir });
    expect(info.platform).toBe(platform);
    expect(info.kernel).toBe(entry.kernel);
    expect(info.installed).toBe(false);
    expect(info.binaryPath.endsWith(getExecutableRelativePath(platform))).toBe(true);
    expect(info.downloadUrl).toBe(entry.url);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("downloads default to .sunbrowser next to the entry script, not the working directory", () => {
  const dir = tempDir("micry-entry-");
  try {
    const script = path.join(dir, "bot.ts");
    const config = new URL("../src/config.ts", import.meta.url).href;
    fs.writeFileSync(script, `import { getCacheDir } from ${JSON.stringify(config)};\nconsole.log(getCacheDir());\n`);
    const env = { ...process.env };
    delete env.MICRYBROWSER_CACHE_DIR;
    const run = spawnSync(process.execPath, [script], { cwd: os.homedir(), env, encoding: "utf-8" });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim()).toBe(path.join(dir, ".sunbrowser"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("proxy normalization splits credentials", () => {
  const p = normalizeProxy("http://user:pass@proxy.example:8080");
  expect(p.server).toBe("http://proxy.example:8080");
  expect(p.username).toBe("user");
  expect(p.password).toBe("pass");
  const s = normalizeProxy({ server: "socks5://host:1080", bypass: ".google.com", username: "u", password: "p" });
  expect(s.server).toBe("socks5://host:1080");
  expect(s.bypass).toBe(".google.com");
});

async function listen(server: net.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

function splice(client: net.Socket, port: number, host: string, reply: string | Buffer): void {
  const remote = net.connect(port, host, () => {
    client.write(reply);
    remote.pipe(client);
    client.pipe(remote);
  });
}

/** Upstream HTTP proxy that requires u:p. */
function fakeHttpProxy(): net.Server {
  return net.createServer((client) => {
    client.once("data", (head: Buffer) => {
      const text = head.toString();
      if (!text.includes(`Proxy-Authorization: Basic ${Buffer.from("u:p").toString("base64")}`)) {
        client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        return;
      }
      const [, host, port] = /^CONNECT (\S+):(\d+) /.exec(text)!;
      splice(client, Number(port), host, "HTTP/1.1 200 Connection established\r\n\r\n");
    });
  });
}

/** Upstream SOCKS5 proxy that requires u:p; each client step arrives as one chunk. */
function fakeSocks5Proxy(): net.Server {
  return net.createServer((client) => {
    let step = 0;
    client.on("data", function onData(chunk: Buffer) {
      if (step++ === 0) {
        client.write(Buffer.from([5, 2]));
      } else if (step === 2) {
        const ok = chunk.equals(Buffer.from([1, 1, ...Buffer.from("u"), 1, ...Buffer.from("p")]));
        if (ok) client.write(Buffer.from([1, 0]));
        else client.end(Buffer.from([1, 1]));
      } else {
        client.off("data", onData);
        splice(client, chunk.readUInt16BE(8), [...chunk.subarray(4, 8)].join("."), Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
    });
  });
}

test("proxy relay gives the browser a credential-free SOCKS5 endpoint", async () => {
  expect(needsRelay(normalizeProxy("socks5://u:p@host:1080")!)).toBe(true);
  expect(needsRelay(normalizeProxy("socks5h://host:1080")!)).toBe(true);
  expect(needsRelay(normalizeProxy("host:8080")!)).toBe(false);

  const echo = net.createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  const upstreams = [fakeHttpProxy(), fakeSocks5Proxy()];
  try {
    for (const [scheme, upstream] of [["http", upstreams[0]], ["socks5", upstreams[1]]] as const) {
      const port = await listen(upstream);
      const relay = await startProxyRelay(normalizeProxy(`${scheme}://u:p@127.0.0.1:${port}`)!);
      const denied = await startProxyRelay(normalizeProxy(`${scheme}://u:wrong@127.0.0.1:${port}`)!);
      try {
        expect(relay.server).toMatch(/^socks5:\/\/127\.0\.0\.1:\d+$/);
        const socket = await openTunnel(normalizeProxy(relay.server), "127.0.0.1", echoPort);
        socket.write("ping");
        const [echoed] = (await once(socket, "data")) as [Buffer];
        expect(echoed.toString()).toBe("ping");
        socket.destroy();
        await expect(openTunnel(normalizeProxy(denied.server), "127.0.0.1", echoPort)).rejects.toThrow(
          "could not reach"
        );
      } finally {
        await relay.close();
        await denied.close();
      }
    }
  } finally {
    echo.close();
    for (const upstream of upstreams) upstream.close();
  }
});

interface ZipEntry {
  name: string;
  data: string;
  /** POSIX file type + permissions. */
  mode?: number;
}

/** Minimal stored (uncompressed) zip. */
function storedZip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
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
  const dir = tempDir("micry-zip-");
  try {
    const zipPath = path.join(dir, "test.zip");
    fs.writeFileSync(zipPath, storedZip([{ name: "a/hello.txt", data: "hello micrybrowser" }]));
    const out = path.join(dir, "out");
    await extractZip(zipPath, out);
    expect(fs.readFileSync(path.join(out, "a", "hello.txt"), "utf-8")).toBe("hello micrybrowser");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("zip extractor rejects symlinks that point outside the target directory", async () => {
  const dir = tempDir("micry-zip-");
  try {
    const zipPath = path.join(dir, "test.zip");
    fs.writeFileSync(zipPath, storedZip([{ name: "a/link", data: "../../outside", mode: 0o120777 }]));
    await expect(extractZip(zipPath, path.join(dir, "out"))).rejects.toThrow(/escapes the archive/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("caller feature switches merge with ours instead of replacing them", () => {
  const args = mergeArgs(
    ["--disable-features=A,B,C", "--lang=en"],
    ["--disable-features=D", "--enable-features=B:p/1", "--lang=de", "about:blank"]
  );
  expect(args).toEqual(["--disable-features=A,C,D", "--lang=de", "--enable-features=B:p/1", "about:blank"]);
});

/** Cache dir + build entry for a one-file SunBrowser archive served from `url`. */
function fakeBuild(dir: string, url: string) {
  const platform = getPlatformKey();
  const exe = getExecutableRelativePath(platform).split(path.sep).join("/");
  const archive = storedZip([{ name: exe, data: "#!/bin/sh\n", mode: 0o100755 }]);
  const md5 = crypto.createHash("md5").update(archive).digest("hex");
  const entry = { platform, system: "test", kernel: "1", release: "2", url, md5, chrome_version: "1.0.0.0" };
  const platformDir = path.join(dir, "browsers", platform);
  fs.mkdirSync(platformDir, { recursive: true });
  return { platform, archive, md5, entry, platformDir, installDir: path.join(platformDir, "1-2") };
}

test("first install resumes a partial download, takes over a dead installer's lock and cleans up", async () => {
  const dir = tempDir("micry-install-");
  const ranges: (string | null)[] = [];
  let archive = Buffer.alloc(0);
  const server = http.createServer((req, res) => {
    ranges.push(req.headers.range ?? null);
    const start = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(start ? 206 : 200, { "content-length": archive.length - start });
    res.end(archive.subarray(start));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  try {
    const build = fakeBuild(dir, `http://127.0.0.1:${(server.address() as AddressInfo).port}/build.zip`);
    archive = build.archive;
    const downloads = path.join(dir, "downloads");
    fs.mkdirSync(downloads);
    const half = Math.floor(archive.length / 2);
    fs.writeFileSync(path.join(downloads, `${build.md5}.zip.part`), archive.subarray(0, half));
    // Lock left behind by an installer that was killed (fresh heartbeat, dead pid).
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    fs.writeFileSync(`${build.installDir}.lock`, `${deadPid}@${os.hostname()}`);

    const binaryPath = await installBuild(build.entry, build.platform, dir);

    expect(ranges).toEqual([`bytes=${half}-`]);
    expect(binaryPath).toBe(path.join(build.installDir, getExecutableRelativePath(build.platform)));
    expect(fs.readFileSync(binaryPath, "utf-8")).toBe("#!/bin/sh\n");
    expect(fs.readdirSync(downloads)).toEqual([]);
    expect(fs.readdirSync(build.platformDir)).toEqual(["1-2"]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a second installer waits for the lock holder instead of downloading", async () => {
  const dir = tempDir("micry-install-");
  try {
    // Port 9 (discard) refuses connections: any download attempt would fail the test.
    const build = fakeBuild(dir, "http://127.0.0.1:9/build.zip");
    fs.writeFileSync(`${build.installDir}.lock`, `${process.pid}@${os.hostname()}`);
    const waiting = installBuild(build.entry, build.platform, dir);
    // Real time on purpose: the waiter polls the lock file on the platform clock;
    // this gives it time to start (and to fail by downloading, if it would).
    await Bun.sleep(300);
    // The lock holder finishes: binary first, marker last.
    const exe = path.join(build.installDir, getExecutableRelativePath(build.platform));
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(build.installDir, ".micrybrowser-complete"), build.md5);
    const binaryPath = await waiting;
    expect(binaryPath).toBe(exe);
    // The waiter must not touch the holder's lock.
    expect(fs.existsSync(`${build.installDir}.lock`)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("humanize presets resolve", () => {
  const cfg = resolveConfig("default");
  expect(cfg.typing_delay).toBeGreaterThan(0);
  expect(resolveConfig("careful").typing_delay).toBeGreaterThanOrEqual(cfg.typing_delay);
});

test("SunBrowser args override Playwright feature list without disabling MediaRouter", async () => {
  const plan = await createSunBrowserPlan({
    options: { googleDocsOffline: false },
    platform: "windows-x64",
    chromeVersion: "158.0.8127.37",
    headless: true,
  });
  try {
    const disabled = plan.args.find((arg) => arg.startsWith("--disable-features="));
    expect(disabled).toBeDefined();
    expect(disabled).not.toContain("MediaRouter");
    // The AutomationControlled flag breaks Turnstile.
    expect(plan.args).not.toContain("--disable-blink-features=AutomationControlled");
  } finally {
    await plan.cleanup();
  }
});

test("stealthArgs: false keeps the host fingerprint but still applies userAgent and locale", async () => {
  const base = { googleDocsOffline: false, stealthArgs: false } as const;
  await expect(
    createSunBrowserPlan({ options: { ...base, screen: [800, 600] }, platform: "linux-x64", chromeVersion: "158.0.8127.37", headless: true })
  ).rejects.toThrow("remove screen");
  const dir = tempDir("micry-nostealth-");
  try {
    const plan = await createSunBrowserPlan({
      options: { ...base, userAgent: "UA", locale: "de-DE" },
      platform: "linux-x64",
      chromeVersion: "158.0.8127.37",
      headless: true,
      userDataDir: dir,
    });
    await plan.cleanup();
    expect(plan.args).toContain("--user-agent=UA");
    expect(plan.args).toContain("--lang=de-DE");
    expect(plan.args.some((arg) => arg.startsWith("--extended-parameters="))).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("webrtc is disabled by default and kept with \"native\"", async () => {
  const paramsOf = async (webrtc?: "native") => {
    const plan = await createSunBrowserPlan({
      options: { googleDocsOffline: false, webrtc },
      platform: "linux-x64",
      chromeVersion: "158.0.8127.37",
      headless: true,
    });
    await plan.cleanup();
    const prefix = "--extended-parameters=";
    return JSON.parse(customBase64Decode(plan.args.find((arg) => arg.startsWith(prefix))!.slice(prefix.length)));
  };
  expect((await paramsOf()).DisableWebRTC).toBe(true);
  expect((await paramsOf("native")).DisableWebRTC).toBeUndefined();
});

test("profiles report a real platform GPU through WebGLFP unless webgl is native", async () => {
  const userId = Buffer.from("0123456789abcdef").toString("base64url");
  const webglConfigOf = async (fingerprint: Record<string, unknown>) => {
    const plan = await createSunBrowserPlan({
      options: { googleDocsOffline: false, fingerprint: { userId, ...fingerprint } },
      platform: "linux-x64",
      chromeVersion: "158.0.8127.37",
      headless: true,
    });
    try {
      const prefix = "--extended-parameters=";
      const encoded = plan.args.find((arg) => arg.startsWith(prefix))!.slice(prefix.length);
      const file = JSON.parse(customBase64Decode(encoded)).WebGLFP;
      return file ? JSON.parse(fs.readFileSync(file, "utf-8")) : undefined;
    } finally {
      await plan.cleanup();
    }
  };

  // Same userId -> same GPU in the Python package (tests/test_unit.py).
  expect(webglPresetFor("linux-x64", userId).renderer).toBe("ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)");
  expect(webglPresetFor("windows-x64", userId).renderer).toBe(
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)"
  );

  const config = await webglConfigOf({});
  expect(config.UNMASKED_VENDOR_WEBGL).toBe("Google Inc. (Intel)");
  expect(config.UNMASKED_RENDERER_WEBGL).toBe(webglPresetFor("linux-x64", userId).renderer);
  expect(config.MAX_TEXTURE_SIZE).toBe(16384);
  expect(config.GPUAdapterInfo).toEqual({ vendor: "intel", architecture: "gen-9" });

  const custom = await webglConfigOf({ webgl: { vendor: "Google Inc. (AMD)", renderer: "ANGLE (AMD, X, OpenGL 4.6)" } });
  expect(custom.UNMASKED_RENDERER_WEBGL).toBe("ANGLE (AMD, X, OpenGL 4.6)");
  expect(custom.GPUAdapterInfo).toBeUndefined();

  expect(await webglConfigOf({ webgl: "native" })).toBeUndefined();

  const dir = tempDir("micry-webgl-");
  try {
    const first = resolveFingerprint({ fingerprint: { webgl: "native" } }, "linux-x64", "158.0.8127.37", dir);
    const second = resolveFingerprint({}, "linux-x64", "158.0.8127.37", dir);
    expect(first.webgl).toBeUndefined();
    // A native profile stays native.
    expect(second.webgl).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Typist presses key names and inserts characters without a US-layout key", async () => {
  const calls: string[] = [];
  const keys = {
    down: async (k: string) => void calls.push(`down:${k}`),
    up: async (k: string) => void calls.push(`up:${k}`),
    insertText: async (t: string) => void calls.push(`text:${t}`),
    cdp: async (p: { type: string; key: string }) => void calls.push(`cdp:${p.type}:${p.key}`),
  };
  const typist = new Typist(keys as never, resolveConfig("default"), 0);
  for (const ch of ["a", "Backspace", "\t", "é", "😀", "\n"]) await typist.key(ch);
  await typist.finish();
  expect(calls.filter((c) => !c.startsWith("up:"))).toEqual([
    "down:a",
    "down:Backspace",
    "text:\t",
    "text:é",
    "text:😀",
    "down:\n",
  ]);
});
