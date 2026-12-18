/**
 * Optional geoip resolution for proxy timezone/locale: one plain HTTP request
 * to ip-api.com through the same proxy tunnel the browser relay uses.
 */

import { WRAPPER_VERSION } from "./version.js";
import { normalizeProxy, openTunnel, type NormalizedProxy } from "./proxy.js";
import type { ProxyOption } from "./types.js";

const COUNTRY_LOCALE: Record<string, string> = {
  US: "en-US",
  GB: "en-GB",
  CA: "en-CA",
  AU: "en-AU",
  DE: "de-DE",
  AT: "de-AT",
  CH: "de-CH",
  FR: "fr-FR",
  ES: "es-ES",
  IT: "it-IT",
  NL: "nl-NL",
  BE: "nl-BE",
  PL: "pl-PL",
  PT: "pt-PT",
  BR: "pt-BR",
  RU: "ru-RU",
  UA: "uk-UA",
  TR: "tr-TR",
  JP: "ja-JP",
  KR: "ko-KR",
  CN: "zh-CN",
  TW: "zh-TW",
  HK: "zh-HK",
  IN: "en-IN",
  ID: "id-ID",
  VN: "vi-VN",
  TH: "th-TH",
  MY: "ms-MY",
  SG: "en-SG",
  PH: "en-PH",
  MX: "es-MX",
  AR: "es-AR",
  CL: "es-CL",
  CO: "es-CO",
  ZA: "en-ZA",
  AE: "ar-AE",
  SA: "ar-SA",
  IL: "he-IL",
  SE: "sv-SE",
  NO: "nb-NO",
  DK: "da-DK",
  FI: "fi-FI",
  CZ: "cs-CZ",
  RO: "ro-RO",
  HU: "hu-HU",
  GR: "el-GR",
  MD: "ro-MD",
};

const GEO_HOST = "ip-api.com";
const GEO_PATH = "/json/?fields=status,countryCode,timezone,query";

export interface GeoInfo {
  ip?: string;
  countryCode?: string;
  timezone?: string;
  locale?: string;
}

function decodeChunked(text: string): string {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const lineEnd = text.indexOf("\r\n", pos);
    if (lineEnd < 0) break;
    const size = parseInt(text.slice(pos, lineEnd).split(";")[0].trim(), 16);
    pos = lineEnd + 2;
    if (!Number.isFinite(size) || size === 0) break;
    out += text.slice(pos, pos + size);
    pos += size + 2;
  }
  return out;
}

async function fetchGeo(proxy: NormalizedProxy | undefined, timeoutMs: number): Promise<unknown> {
  const socket = await openTunnel(proxy, GEO_HOST, 80, timeoutMs);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error("geoip request timed out")));
  try {
    socket.write(
      `GET ${GEO_PATH} HTTP/1.1\r\n` +
        `Host: ${GEO_HOST}\r\n` +
        `User-Agent: micrybrowser/${WRAPPER_VERSION}\r\n` +
        `Accept: application/json\r\n` +
        `Connection: close\r\n\r\n`
    );
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    const headerEnd = text.indexOf("\r\n\r\n");
    if (headerEnd < 0) throw new Error("Invalid geoip HTTP response");
    const headers = text.slice(0, headerEnd).toLowerCase();
    const status = Number(headers.split(" ")[1] ?? 0);
    if (status !== 200) throw new Error(`geoip HTTP ${status}`);
    let body = text.slice(headerEnd + 4);
    if (headers.includes("transfer-encoding: chunked")) body = decodeChunked(body);
    return JSON.parse(body);
  } finally {
    socket.destroy();
  }
}

function parseGeo(data: unknown): GeoInfo | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as { status?: string; countryCode?: string; timezone?: string; query?: string };
  if (obj.status !== "success") return null;
  return {
    ip: obj.query,
    countryCode: obj.countryCode,
    timezone: obj.timezone,
    locale: obj.countryCode ? COUNTRY_LOCALE[obj.countryCode] ?? "en-US" : "en-US",
  };
}

export async function resolveGeoip(
  proxy: ProxyOption | undefined,
  options: { timeoutMs?: number } = {}
): Promise<GeoInfo | null> {
  const normalized = normalizeProxy(proxy);
  try {
    return parseGeo(await fetchGeo(normalized, options.timeoutMs ?? 12000));
  } catch {
    return null;
  }
}
