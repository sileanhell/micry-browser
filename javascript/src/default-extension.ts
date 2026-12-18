/**
 * Google Docs Offline extension downloaded from the Chrome Web Store.
 *
 * The CRX3 is downloaded from the official update endpoint and its RSA
 * signature is checked against the extension's own public key (the key whose
 * hash is the extension ID `ghbmnnjooekpmoecnnnilnnbdlolhkhi`), so Chrome
 * assigns the real ID. It is extracted and cached per Chrome major version
 * under `.sunbrowser/extensions/`.
 */

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { getCacheDir } from "./config.js";
import { extractZip } from "./zip.js";

export const GOOGLE_DOCS_OFFLINE_ID = "ghbmnnjooekpmoecnnnilnnbdlolhkhi";

// Chromium signs CRX3 data as: context string with its NUL, le32 size of the
// signed header data, the signed header data, then the archive.
const CRX3_SIGNATURE_CONTEXT = Buffer.from("CRX3 SignedData\0", "latin1");
const CRX3_SIGNED_HEADER_DATA = 10000;
const CRX3_SHA256_WITH_RSA = 2;

function extensionIdFromHash(hash: Buffer): string {
  let id = "";
  for (const ch of hash.subarray(0, 16).toString("hex")) id += String.fromCharCode(97 + parseInt(ch, 16));
  return id;
}

function extensionIdFromPublicKey(publicKey: Buffer): string {
  return extensionIdFromHash(crypto.createHash("sha256").update(publicKey).digest());
}

function readVarint(buf: Buffer, offset: number): [number, number] {
  let value = 0;
  let scale = 1;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error("Truncated CRX protobuf");
    const byte = buf[pos++];
    value += (byte & 0x7f) * scale;
    if (!(byte & 0x80)) return [value, pos];
    scale *= 128;
    if (scale > 2 ** 35) throw new Error("Invalid CRX protobuf varint");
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
    const wire = tag % 8;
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
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > buf.length) throw new Error("Truncated CRX protobuf field");
    } else {
      throw new Error(`Unsupported CRX protobuf wire type ${wire}`);
    }
  }
  return fields;
}

function bytesField(fields: ProtoField[], field: number): Buffer | undefined {
  const value = fields.find((f) => f.field === field)?.value;
  return Buffer.isBuffer(value) ? value : undefined;
}

/** Return the archive and public key of a CRX3 signed by the Google Docs Offline key. */
function parseCrx(buf: Buffer): { zip: Buffer; publicKey: Buffer } {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "Cr24") {
    throw new Error("Downloaded extension is not a CRX archive");
  }
  const version = buf.readUInt32LE(4);
  if (version !== 3) throw new Error(`Unsupported CRX version ${version}`);
  const zipStart = 12 + buf.readUInt32LE(8);
  if (zipStart > buf.length) throw new Error("Truncated CRX3 header");
  const header = parseProto(buf.subarray(12, zipStart));
  const signedHeaderData = bytesField(header, CRX3_SIGNED_HEADER_DATA);
  const crxId = signedHeaderData && bytesField(parseProto(signedHeaderData), 1);
  if (!signedHeaderData || !crxId || extensionIdFromHash(crxId) !== GOOGLE_DOCS_OFFLINE_ID) {
    throw new Error("CRX is not the Google Docs Offline extension");
  }
  const zip = buf.subarray(zipStart);
  const signedSize = Buffer.alloc(4);
  signedSize.writeUInt32LE(signedHeaderData.length);
  for (const entry of header) {
    if (entry.field !== CRX3_SHA256_WITH_RSA || !Buffer.isBuffer(entry.value)) continue;
    const proof = parseProto(entry.value);
    const publicKey = bytesField(proof, 1);
    const signature = bytesField(proof, 2);
    if (!publicKey || !signature || extensionIdFromPublicKey(publicKey) !== GOOGLE_DOCS_OFFLINE_ID) continue;
    const verified = crypto
      .createVerify("sha256")
      .update(CRX3_SIGNATURE_CONTEXT)
      .update(signedSize)
      .update(signedHeaderData)
      .update(zip)
      .verify({ key: publicKey, format: "der", type: "spki" }, signature);
    if (!verified) throw new Error("CRX signature verification failed");
    return { zip, publicKey };
  }
  throw new Error("CRX is not signed by the Google Docs Offline key");
}

async function isGoogleDocsOfflineDir(dir: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(dir, "manifest.json"), "utf-8")) as { key?: unknown };
    return typeof manifest.key === "string" && extensionIdFromPublicKey(Buffer.from(manifest.key, "base64")) === GOOGLE_DOCS_OFFLINE_ID;
  } catch {
    return false;
  }
}

async function downloadCrx(chromeVersion: string): Promise<Buffer> {
  const url =
    "https://clients2.google.com/service/update2/crx" +
    `?response=redirect&prodversion=${encodeURIComponent(chromeVersion)}` +
    `&acceptformat=crx3&x=id%3D${GOOGLE_DOCS_OFFLINE_ID}%26uc`;
  const res = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0", accept: "application/x-chrome-extension,*/*" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Chrome Web Store returned HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function installExtension(cacheRoot: string, chromeVersion: string): Promise<void> {
  const parent = path.dirname(cacheRoot);
  await fsp.mkdir(parent, { recursive: true });
  const tmp = await fsp.mkdtemp(path.join(parent, ".download-"));
  try {
    const { zip, publicKey } = parseCrx(await downloadCrx(chromeVersion));
    const zipPath = path.join(tmp, "extension.zip");
    const extDir = path.join(tmp, "ext");
    await fsp.writeFile(zipPath, zip);
    await extractZip(zipPath, extDir);

    // Unpacked extensions get their ID from manifest.key.
    const manifestPath = path.join(extDir, "manifest.json");
    const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf-8")) as Record<string, unknown>;
    manifest.key = publicKey.toString("base64");
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf-8");

    try {
      await fsp.rename(extDir, cacheRoot);
    } catch {
      // Another launch installed it first; a broken leftover is replaced.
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
  /** SunBrowser's Chrome version; the Web Store serves the build compatible with it. */
  chromeVersion: string;
}

export function googleDocsOfflineDir(options: GoogleDocsOfflineOptions): string {
  const major = options.chromeVersion.split(".")[0];
  return path.join(getCacheDir({ cacheDir: options.cacheDir }), "extensions", "google-docs-offline", major);
}

/**
 * Return the unpacked Google Docs Offline directory for `--load-extension`,
 * downloading it into the `.sunbrowser/extensions` cache on first use. The
 * extension is optional: when it cannot be prepared, a warning is emitted and
 * `null` is returned so the browser launches without it.
 */
export async function prepareGoogleDocsOffline(options: GoogleDocsOfflineOptions): Promise<string | null> {
  const cacheRoot = googleDocsOfflineDir(options);
  try {
    if (!(await isGoogleDocsOfflineDir(cacheRoot))) await installExtension(cacheRoot, options.chromeVersion);
    return cacheRoot;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    process.emitWarning(
      `Google Docs Offline extension unavailable (${reason}); launching without it. ` +
        "Set googleDocsOffline: false to skip it."
    );
    return null;
  }
}
