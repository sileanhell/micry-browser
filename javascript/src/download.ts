/**
 * Manifest fetching, binary download, cache and verification for SunBrowser.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import {
  BUNDLED_MANIFEST,
  DOWNLOAD_IDLE_TIMEOUT_MS,
  MANIFEST_TIMEOUT_MS,
  getBinaryDir,
  getCacheDir,
  getDownloadCacheDir,
  getExecutablePath,
  getLocalBinaryOverride,
  getManifestPath,
  getManifestUrl,
  getPlatformKey,
  normalizeRequestedVersion,
  readJsonFile,
  type PlatformKey,
} from "./config.js";
import type { BinaryInfo, Manifest, ManifestPlatformEntry } from "./types.js";
import { WRAPPER_VERSION } from "./version.js";
import { extractZip } from "./zip.js";
import { ensureGoogleDocsOfflineExtension } from "./default-extension.js";

export class BinaryVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BinaryVerificationError";
  }
}

const manifestCache = new Map<string, Manifest>();

async function fetchJson(url: string, timeoutMs: number): Promise<Manifest> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": `micrybrowser/${WRAPPER_VERSION}`, accept: "application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return (await res.json()) as Manifest;
  } finally {
    clearTimeout(timer);
  }
}

type ManifestOptions = { manifestUrl?: string; manifestPath?: string };

/** Explicit manifest path, then explicit URL, then the manifest bundled with the package. */
export async function loadManifest(options?: ManifestOptions): Promise<Manifest> {
  const localPath = getManifestPath(options);
  if (localPath) return readJsonFile<Manifest>(localPath);
  const url = getManifestUrl(options);
  if (!url) return BUNDLED_MANIFEST;
  const cached = manifestCache.get(url);
  if (cached) return cached;
  const manifest = await fetchJson(url, MANIFEST_TIMEOUT_MS);
  if (!manifest?.platforms) throw new Error(`Invalid micrybrowser manifest at ${url}: missing platforms`);
  manifestCache.set(url, manifest);
  return manifest;
}

export function selectEntry(manifest: Manifest, platform: PlatformKey, requestedVersion?: string): ManifestPlatformEntry {
  const entry = manifest.platforms?.[platform];
  if (!entry) {
    throw new Error(`Manifest has no SunBrowser build for ${platform}`);
  }
  const pin = normalizeRequestedVersion(requestedVersion);
  if (!pin) return entry;
  if (entry.kernel === pin || entry.release === pin || entry.chrome_version === pin) return entry;
  // Allow a pinned manifest that contains a platform-specific map? Keep strict.
  throw new Error(
    `Requested SunBrowser version ${pin} is not available for ${platform} ` +
      `(manifest has kernel ${entry.kernel}, release ${entry.release})`
  );
}

function md5File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fs.createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex").toLowerCase()));
  });
}

function markerPath(installDir: string): string {
  return path.join(installDir, ".micrybrowser-complete");
}

async function isInstalled(installDir: string, entry: ManifestPlatformEntry, platform: PlatformKey): Promise<boolean> {
  try {
    const exe = getExecutablePath(installDir, platform);
    await fsp.access(exe, fs.constants.F_OK);
    if (process.platform !== "win32") await fsp.access(exe, fs.constants.X_OK);
    const marker = await fsp.readFile(markerPath(installDir), "utf-8");
    return marker.trim().toLowerCase() === entry.md5.toLowerCase();
  } catch {
    return false;
  }
}

const DOWNLOAD_ATTEMPTS = 3;
const LOCK_STALE_MS = 60_000;
const LOCK_HEARTBEAT_MS = 15_000;
const LOCK_POLL_MS = 1_000;
// Windows: give up after this many polls that cannot create the lock (EPERM).
const LOCK_MAX_DENIED = 30;
const UNUSED_BUILD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LEFTOVER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Download `url` into `part`, continuing a previous partial file when the server
 * honours ranges. Aborts when no data arrives for DOWNLOAD_IDLE_TIMEOUT_MS.
 */
async function downloadToPart(url: string, part: string): Promise<void> {
  const offset = await fsp.stat(part).then((s) => s.size, () => 0);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`No data for ${DOWNLOAD_IDLE_TIMEOUT_MS / 1000}s downloading ${url}`)),
    DOWNLOAD_IDLE_TIMEOUT_MS
  );
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": `micrybrowser/${WRAPPER_VERSION}`,
        ...(offset ? { range: `bytes=${offset}-` } : {}),
      },
    });
    // The partial file already holds the whole archive; the MD5 check decides.
    if (res.status === 416) return;
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} downloading ${url}`);
    const resumed = offset > 0 && res.status === 206;
    // Every chunk restarts the idle timer.
    const idleWatch = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        timer.refresh();
        done(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>),
      idleWatch,
      fs.createWriteStream(part, { flags: resumed ? "a" : "w" })
    );
  } finally {
    clearTimeout(timer);
  }
}

async function downloadArchive(entry: ManifestPlatformEntry, cacheDir: string | undefined): Promise<string> {
  const dir = getDownloadCacheDir(cacheDir);
  await fsp.mkdir(dir, { recursive: true });
  const md5 = entry.md5.toLowerCase();
  const archive = path.join(dir, `${md5}.zip`);
  const part = `${archive}.part`;
  // A verified archive survives a failed extraction; reuse it.
  if (await md5File(archive).then((hash) => hash === md5, () => false)) return archive;
  let lastError: unknown;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      await downloadToPart(entry.url, part);
    } catch (err) {
      lastError = err;
      if (attempt < DOWNLOAD_ATTEMPTS) await sleep(2000 * attempt);
      continue;
    }
    const actual = await md5File(part);
    if (actual === md5) {
      await fsp.rename(part, archive);
      return archive;
    }
    await fsp.rm(part, { force: true });
    lastError = new BinaryVerificationError(`SunBrowser archive MD5 mismatch: expected ${md5}, got ${actual}`);
  }
  throw lastError;
}

async function installFromArchive(archive: string, entry: ManifestPlatformEntry, platform: PlatformKey, finalDir: string): Promise<void> {
  const parent = path.dirname(finalDir);
  await fsp.mkdir(parent, { recursive: true });
  const tmpDir = await fsp.mkdtemp(path.join(parent, ".extract-"));
  try {
    await extractZip(archive, tmpDir);
    await fsp.rm(finalDir, { recursive: true, force: true });
    try {
      await fsp.rename(tmpDir, finalDir);
    } catch {
      await fsp.cp(tmpDir, finalDir, { recursive: true });
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
    if (process.platform !== "win32") await fsp.chmod(getExecutablePath(finalDir, platform), 0o755).catch(() => {});
    // The marker goes last: a directory without it is never treated as installed.
    await fsp.writeFile(markerPath(finalDir), entry.md5.toLowerCase(), "utf-8");
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Whether the process that wrote `owner` ("<pid>@<host>") still runs. Unknown
 * owners and other hosts count as alive; the heartbeat age decides for them.
 */
function lockOwnerAlive(owner: string): boolean {
  const [pid, host] = owner.trim().split("@");
  if (!pid || host !== os.hostname()) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Cross-process install lock, shared with the Python package: a file created
 * exclusively next to the install dir, holding "<pid>@<host>" and kept fresh by a
 * heartbeat. It is taken over at once when its owner process is gone (Ctrl+C,
 * kill), or after LOCK_STALE_MS without a heartbeat.
 * Returns null without locking when `isDone` reports another process finished.
 */
async function acquireInstallLock(
  lockPath: string,
  isDone: () => Promise<boolean>
): Promise<(() => Promise<void>) | null> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}@${os.hostname()}`;
  let denied = 0;
  for (;;) {
    try {
      await fsp.writeFile(lockPath, token, { flag: "wx" });
      const heartbeat = setInterval(() => {
        const now = new Date();
        fs.utimes(lockPath, now, now, () => {});
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      return async () => {
        clearInterval(heartbeat);
        // A waiter may have taken the lock over (stalled heartbeat): leave theirs.
        if ((await fsp.readFile(lockPath, "utf-8").catch(() => null)) === token) await fsp.rm(lockPath, { force: true });
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows reports EPERM while a released lock file is still being deleted;
      // a directory without write access reports it for good.
      if (code === "EPERM" && process.platform === "win32" && ++denied < LOCK_MAX_DENIED) {
        await sleep(LOCK_POLL_MS);
        continue;
      }
      if (code !== "EEXIST") throw err;
    }
    denied = 0;
    if (await isDone()) return null;
    const lock = await Promise.all([fsp.stat(lockPath), fsp.readFile(lockPath, "utf-8")]).catch(() => null);
    if (lock && (Date.now() - lock[0].mtimeMs > LOCK_STALE_MS || !lockOwnerAlive(lock[1]))) {
      // Move the abandoned lock aside first so only one waiter takes it over. If
      // another waiter replaced it meanwhile, the moved file is their live lock: put it back.
      const stale = `${lockPath}.${process.pid}.stale`;
      if (await fsp.rename(lockPath, stale).then(() => true, () => false)) {
        const moved = await Promise.all([fsp.stat(stale), fsp.readFile(stale, "utf-8")]).catch(() => null);
        if (moved && (moved[1] !== lock[1] || moved[0].mtimeMs !== lock[0].mtimeMs)) {
          await fsp.link(stale, lockPath).catch(() => {});
        }
        await fsp.rm(stale, { force: true });
      }
      continue;
    }
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * Remove builds of this platform that no launch used for 30 days, plus leftovers
 * of interrupted installs and downloads. Runs after a new build is installed.
 */
async function pruneCache(keepDir: string, cacheDir: string | undefined): Promise<void> {
  const now = Date.now();
  const platformDir = path.dirname(keepDir);
  for (const name of await fsp.readdir(platformDir).catch(() => [] as string[])) {
    const dir = path.join(platformDir, name);
    if (dir === keepDir || name.endsWith(".lock") || fs.existsSync(`${dir}.lock`)) continue;
    const lastUsed = await fsp.stat(markerPath(dir)).then((s) => s.mtimeMs, () => null);
    const age = now - (lastUsed ?? (await fsp.stat(dir).then((s) => s.mtimeMs, () => now)));
    if (age < (lastUsed === null ? LEFTOVER_TTL_MS : UNUSED_BUILD_TTL_MS)) continue;
    // Drop the marker first: a partly deleted build must not look installed.
    await fsp.rm(markerPath(dir), { force: true }).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const downloads = getDownloadCacheDir(cacheDir);
  for (const name of await fsp.readdir(downloads).catch(() => [] as string[])) {
    const file = path.join(downloads, name);
    const age = now - (await fsp.stat(file).then((s) => s.mtimeMs, () => now));
    if (age >= LEFTOVER_TTL_MS) await fsp.rm(file, { force: true }).catch(() => {});
  }
}

export interface EnsureBinaryOptions {
  browserVersion?: string;
  manifestUrl?: string;
  manifestPath?: string;
  cacheDir?: string;
  /** Also download the Google Docs Offline extension (default: true). */
  googleDocsOffline?: boolean;
}

export interface ResolvedBinary {
  binaryPath: string;
  platform: PlatformKey;
  entry: ManifestPlatformEntry | null;
}

export async function resolveBinary(options: EnsureBinaryOptions = {}): Promise<ResolvedBinary> {
  const platform = getPlatformKey();
  const ensureExtension = async (entry: ManifestPlatformEntry | null): Promise<void> => {
    if (options.googleDocsOffline === false) return;
    const chromeVersion = entry?.chrome_version ?? (entry?.kernel ? `${entry.kernel}.0.0.0` : "158.0.0.0");
    await ensureGoogleDocsOfflineExtension({ cacheDir: options.cacheDir, chromeVersion });
  };
  const override = getLocalBinaryOverride();
  if (override) {
    let entry: ManifestPlatformEntry | null = null;
    try {
      const manifest = await loadManifest(options);
      entry = selectEntry(manifest, platform, options.browserVersion);
    } catch {
      entry = null;
    }
    await ensureExtension(entry);
    return { binaryPath: override, platform, entry };
  }
  const manifest = await loadManifest(options);
  const entry = selectEntry(manifest, platform, options.browserVersion);
  const installDir = getBinaryDir(platform, entry.kernel, entry.release, options.cacheDir);
  const binaryPath = getExecutablePath(installDir, platform);
  const installed = () => isInstalled(installDir, entry, platform);
  if (await installed()) {
    // The marker's mtime records the last use; pruneCache keeps recently used builds.
    const now = new Date();
    await fsp.utimes(markerPath(installDir), now, now).catch(() => {});
  } else {
    const release = await acquireInstallLock(`${installDir}.lock`, installed);
    if (release) {
      try {
        if (!(await installed())) {
          const archive = await downloadArchive(entry, options.cacheDir);
          await installFromArchive(archive, entry, platform, installDir);
          await fsp.rm(archive, { force: true });
          await pruneCache(installDir, options.cacheDir);
        }
      } finally {
        await release();
      }
    }
  }
  await ensureExtension(entry);
  return { binaryPath, platform, entry };
}

export async function ensureBinary(options: EnsureBinaryOptions = {}): Promise<string> {
  return (await resolveBinary(options)).binaryPath;
}

export async function binaryInfo(options: EnsureBinaryOptions = {}): Promise<BinaryInfo> {
  const platform = getPlatformKey();
  let entry: ManifestPlatformEntry | undefined;
  try {
    const manifest = await loadManifest(options);
    entry = selectEntry(manifest, platform, options.browserVersion);
  } catch {
    // report unavailable manifest gracefully
  }
  const installDir = entry ? getBinaryDir(platform, entry.kernel, entry.release, options.cacheDir) : null;
  const exe = installDir ? getExecutablePath(installDir, platform) : null;
  const installed = entry && installDir ? await isInstalled(installDir, entry, platform) : false;
  return {
    version: entry ? entry.chrome_version ?? entry.kernel : null,
    kernel: entry?.kernel ?? null,
    release: entry?.release ?? null,
    platform,
    binaryPath: exe,
    installed,
    cacheDir: installDir,
    downloadUrl: entry?.url ?? null,
    manifestSource: getManifestPath(options) ?? getManifestUrl(options) ?? "bundled",
  };
}

export async function clearCache(options: { cacheDir?: string } = {}): Promise<void> {
  const dir = getCacheDir(options);
  await fsp.rm(path.join(dir, "browsers"), { recursive: true, force: true });
  await fsp.rm(path.join(dir, "downloads"), { recursive: true, force: true });
  await fsp.rm(path.join(dir, "tmp"), { recursive: true, force: true });
  await fsp.rm(path.join(dir, "extensions"), { recursive: true, force: true });
}
