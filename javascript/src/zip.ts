/**
 * Minimal ZIP extractor with symlink and POSIX mode support.
 * Handles the SunBrowser zips (stored/deflate, <4 GiB entries, no zip64).
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  externalAttrs: number;
  isSymlink: boolean;
  isDirectory: boolean;
  mode: number;
}

function findEocd(buf: Buffer): number {
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  throw new Error("Invalid zip: end of central directory not found");
}

function readCentralDirectory(filePath: string): ZipEntry[] {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const tailLen = Math.min(stat.size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, stat.size - tailLen);
    const eocdPos = findEocd(tail);
    const count = tail.readUInt16LE(eocdPos + 10);
    const cdSize = tail.readUInt32LE(eocdPos + 12);
    const cdOffset = tail.readUInt32LE(eocdPos + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new Error("Zip64 archives are not supported");
    }
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    const entries: ZipEntry[] = [];
    let pos = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) throw new Error("Invalid zip central directory");
      const method = cd.readUInt16LE(pos + 10);
      const compressedSize = cd.readUInt32LE(pos + 20);
      const uncompressedSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const externalAttrs = cd.readUInt32LE(pos + 38);
      const localHeaderOffset = cd.readUInt32LE(pos + 42);
      const nameBuf = cd.subarray(pos + 46, pos + 46 + nameLen);
      // SunBrowser archives use ASCII names; UTF-8 also covers the 0x800 "UTF-8 names" flag.
      const name = nameBuf.toString("utf8");
      const mode = (externalAttrs >>> 16) & 0o7777;
      const fileType = (externalAttrs >>> 16) & 0o170000;
      entries.push({
        name,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        externalAttrs,
        isSymlink: fileType === 0o120000,
        isDirectory: name.endsWith("/") || fileType === 0o040000,
        mode,
      });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

async function extractEntry(filePath: string, entry: ZipEntry, destDir: string): Promise<void> {
  const root = path.resolve(destDir);
  const dest = path.resolve(root, entry.name);
  if (!dest.startsWith(root + path.sep) && dest !== root) {
    throw new Error(`Zip slip detected: ${entry.name}`);
  }
  if (entry.isDirectory) {
    await fsp.mkdir(dest, { recursive: true });
    return;
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  const fd = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(30);
    await fd.read(header, 0, 30, entry.localHeaderOffset);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error("Invalid zip local header");
    const nameLen = header.readUInt16LE(26);
    const extraLen = header.readUInt16LE(28);
    const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;

    if (entry.isSymlink) {
      const raw = Buffer.alloc(entry.compressedSize);
      await fd.read(raw, 0, entry.compressedSize, dataStart);
      const target = entry.method === 8 ? zlib.inflateRawSync(raw) : raw;
      const linkTarget = target.toString("utf8");
      const resolved = path.resolve(path.dirname(dest), linkTarget);
      if (!resolved.startsWith(root + path.sep) && resolved !== root) {
        throw new Error(`Zip symlink escapes the archive: ${entry.name} -> ${linkTarget}`);
      }
      await fsp.rm(dest, { force: true });
      if (process.platform === "win32") {
        // Windows may refuse symlinks without privileges; copy the target instead.
        try {
          await fsp.symlink(linkTarget, dest);
        } catch {
          try {
            await fsp.cp(resolved, dest, { recursive: true });
          } catch {
            // leave absent; target is usually also extracted
          }
        }
      } else {
        await fsp.symlink(linkTarget, dest);
      }
      return;
    }

    if (entry.compressedSize === 0) {
      await fsp.writeFile(dest, Buffer.alloc(0));
    } else {
      if (entry.method !== 0 && entry.method !== 8) {
        throw new Error(`Unsupported zip compression method ${entry.method} for ${entry.name}`);
      }
      const readStream = fs.createReadStream(filePath, {
        start: dataStart,
        end: dataStart + entry.compressedSize - 1,
      });
      const writeStream = fs.createWriteStream(dest);
      if (entry.method === 0) await pipeline(readStream, writeStream);
      else await pipeline(readStream, zlib.createInflateRaw(), writeStream);
    }

    if (process.platform !== "win32") {
      const executable = entry.mode === 0 ? entry.name.endsWith(".exe") : (entry.mode & 0o111) !== 0;
      const mode = entry.mode ? entry.mode : executable ? 0o755 : 0o644;
      await fsp.chmod(dest, mode);
    }
  } finally {
    await fd.close();
  }
}

const EXTRACT_CONCURRENCY = 8;

export async function extractZip(zipPath: string, destDir: string): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const entries = readCentralDirectory(zipPath);
  const files = entries.filter((entry) => !entry.isSymlink);
  let next = 0;
  let failed = false;
  // After the first error the other workers stop taking entries: the caller
  // removes the directory as soon as this rejects.
  const worker = async (): Promise<void> => {
    while (!failed && next < files.length) {
      try {
        await extractEntry(zipPath, files[next++], destDir);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  const results = await Promise.allSettled(Array.from({ length: EXTRACT_CONCURRENCY }, worker));
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
  // Symlinks last: the Windows copy fallback needs their targets on disk.
  for (const entry of entries) {
    if (entry.isSymlink) await extractEntry(zipPath, entry, destDir);
  }
}
