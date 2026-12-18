/**
 * Google Docs Offline extension downloaded from the Chrome Web Store.
 *
 * The CRX is downloaded from the official update endpoint, verified against
 * the extension's public key (so Chrome assigns the real ID
 * `ghbmnnjooekpmoecnnnilnnbdlolhkhi`), extracted and cached under
 * `.sunbrowser/extensions/`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { getCacheDir } from "./config.js";
import { extractZip } from "./zip.js";

export const GOOGLE_DOCS_OFFLINE_ID = "ghbmnnjooekpmoecnnnilnnbdlolhkhi";
export const GOOGLE_DOCS_OFFLINE_NAME = "Google Docs Offline";

function extensionIdFromPublicKey(publicKey: Buffer): string {
  const hex = crypto.createHash("sha256").update(publicKey).digest("hex").slice(0, 32);
  let id = "";
  for (const ch of hex) id += String.fromCharCode(97 + parseInt(ch, 16));
  return id;
}

function readVarint(buf: Buffer, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error("Truncated CRX protobuf");
    const byte = buf[pos++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value, pos];
    shift += 7;
    if (shift > 35) throw new Error("Invalid CRX protobuf varint");
  }
}

interface ProtoField {
  field: number;
  value: Buffer | number;
}

function parseProto(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag: number;
    [tag, pos] = readVarint(buf, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      let value: number;
      [value, pos] = readVarint(buf, pos);
      fields.push({ field, value });
    } else if (wire === 2) {
      let length: number;
      [length, pos] = readVarint(buf, pos);
      if (pos + length > buf.length) throw new Error("Truncated CRX protobuf field");
      fields.push({ field, value: buf.subarray(pos, pos + length) });
      pos += length;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error("Truncated CRX protobuf field");
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error("Truncated CRX protobuf field");
      pos += 4;
    } else {
      throw new Error(`Unsupported CRX protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function parseCrx(buf: Buffer): { zip: Buffer; publicKey: Buffer } {
  if (buf.length < 16 || buf.subarray(0, 4).toString("ascii") !== "Cr24") {
    throw new Error("Downloaded extension is not a CRX archive");
  }
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerSize = buf.readUInt32LE(8);
    const zipStart = 12 + headerSize;
    if (zipStart > buf.length) throw new Error("Truncated CRX3 header");
    const header = buf.subarray(12, zipStart);
    let publicKey: Buffer | undefined;
    for (const entry of parseProto(header)) {
      if (entry.field !== 2 && entry.field !== 3) continue;
      if (!Buffer.isBuffer(entry.value)) continue;
      const proof = parseProto(entry.value).find((f) => f.field === 1);
      if (proof && Buffer.isBuffer(proof.value) && extensionIdFromPublicKey(proof.value) === GOOGLE_DOCS_OFFLINE_ID) {
        publicKey = proof.value;
        break;
      }
    }
    if (!publicKey) throw new Error("CRX does not contain the Google Docs Offline public key");
    return { zip: buf.subarray(zipStart), publicKey };
  }
  if (version === 2) {
    const keyLength = buf.readUInt32LE(8);
    const signatureLength = buf.readUInt32LE(12);
    const keyStart = 16;
    const zipStart = keyStart + keyLength + signatureLength;
    if (zipStart > buf.length) throw new Error("Truncated CRX2 header");
    const publicKey = buf.subarray(keyStart, keyStart + keyLength);
    if (extensionIdFromPublicKey(publicKey) !== GOOGLE_DOCS_OFFLINE_ID) {
      throw new Error("CRX does not contain the Google Docs Offline public key");
    }
    return { zip: buf.subarray(zipStart), publicKey };
  }
  throw new Error(`Unsupported CRX version ${version}`);
}

async function isGoogleDocsOfflineDir(dir: string): Promise<boolean> {
  try {
    const manifestPath = path.join(dir, "manifest.json");
    const scriptPath = path.join(dir, "page_embed_script.js");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8")) as { key?: unknown };
    if (typeof manifest.key !== "string") return false;
    const publicKey = Buffer.from(manifest.key, "base64");
    if (extensionIdFromPublicKey(publicKey) !== GOOGLE_DOCS_OFFLINE_ID) return false;
    await fsp.access(scriptPath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function downloadCrx(chromeVersion: string): Promise<Buffer> {
  const url =
    "https://clients2.google.com/service/update2/crx" +
    `?response=redirect&prodversion=${encodeURIComponent(chromeVersion)}` +
    `&acceptformat=crx2,crx3&x=id%3D${GOOGLE_DOCS_OFFLINE_ID}%26uc`;
  const res = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0", accept: "application/x-chrome-extension,*/*" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Chrome Web Store returned HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function installDownloadedExtension(cacheRoot: string, chromeVersion: string): Promise<void> {
  const parent = path.dirname(cacheRoot);
  await fsp.mkdir(parent, { recursive: true });
  const tmp = await fsp.mkdtemp(path.join(parent, ".download-"));
  try {
    const crx = await downloadCrx(chromeVersion);
    const { zip, publicKey } = parseCrx(crx);
    const zipPath = path.join(tmp, "extension.zip");
    const extDir = path.join(tmp, "ext");
    await fsp.writeFile(zipPath, zip);
    await extractZip(zipPath, extDir);
    await fsp.rm(zipPath, { force: true });

    const manifestPath = path.join(extDir, "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    manifest.key = publicKey.toString("base64");
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");
    if (!(await isGoogleDocsOfflineDir(extDir))) throw new Error("Downloaded extension manifest is invalid");

    try {
      await fsp.rename(extDir, cacheRoot);
    } catch {
      if (await isGoogleDocsOfflineDir(cacheRoot)) return;
      await fsp.rm(cacheRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      await fsp.rename(extDir, cacheRoot);
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export interface GoogleDocsOfflineOptions {
  cacheDir?: string;
  chromeVersion?: string;
}

export function googleDocsOfflineDir(options: GoogleDocsOfflineOptions = {}): string {
  return path.join(getCacheDir({ cacheDir: options.cacheDir }), "extensions", "google-docs-offline");
}

/**
 * Ensure the Google Docs Offline extension is downloaded and unpacked in the
 * persistent `.sunbrowser/extensions` cache. Returns the directory ready for
 * `--load-extension`.
 */
export async function ensureGoogleDocsOfflineExtension(
  options: GoogleDocsOfflineOptions = {}
): Promise<string> {
  const cacheRoot = googleDocsOfflineDir(options);
  if (await isGoogleDocsOfflineDir(cacheRoot)) return cacheRoot;
  try {
    await installDownloadedExtension(cacheRoot, options.chromeVersion ?? "158.0.0.0");
    if (await isGoogleDocsOfflineDir(cacheRoot)) return cacheRoot;
    throw new Error("downloaded extension manifest is invalid");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to prepare the default Google Docs Offline extension: ${reason}. ` +
        "Set googleDocsOffline: false to launch without it."
    );
  }
}
