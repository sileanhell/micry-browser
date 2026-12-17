/**
 * Optional geoip resolution for proxy timezone/locale.
 *
 * HTTP proxies go through Playwright's request API. SOCKS5 proxies (including
 * username/password auth, which Chromium/Playwright cannot pass natively) use a
 * small SOCKS5 HTTP client below.
 */

import net from "node:net";
import { once } from "node:events";
import { request, type APIRequestContext } from "playwright-core";

import { WRAPPER_VERSION } from "./version.js";
import { isSocksProxy, normalizeProxy, proxyToPlaywright, type NormalizedProxy } from "./proxy.js";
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

const GEO_URL = "http://ip-api.com/json/?fields=status,countryCode,timezone,query";

export interface GeoInfo {
  ip?: string;
  countryCode?: string;
  timezone?: string;
  locale?: string;
}

interface ReaderWaiter {
  n?: number;
  resolve: (value: Buffer) => void;
  reject: (err: Error) => void;
}

class SocketReader {
  private buf = Buffer.alloc(0);
  private ended = false;
  private error: Error | null = null;
  private waiters: ReaderWaiter[] = [];

  constructor(socket: net.Socket) {
    socket.on("data", (data: Buffer) => {
      this.buf = Buffer.concat([this.buf, data]);
      this.flush();
    });
    socket.on("end", () => {
      this.ended = true;
      this.flush();
    });
    socket.on("close", () => {
      this.ended = true;
      this.flush();
    });
    socket.on("error", (err: Error) => {
      this.error = err;
      this.flush();
    });
  }

  private flush(): void {
    while (this.waiters.length) {
      const waiter = this.waiters[0];
      if (waiter.n === undefined) {
        if (this.error) {
          this.waiters.shift();
          waiter.reject(this.error);
          continue;
        }
        if (this.ended) {
          this.waiters.shift();
          const out = this.buf;
          this.buf = Buffer.alloc(0);
          waiter.resolve(out);
          continue;
        }
        break;
      }
      if (this.buf.length >= waiter.n) {
        const out = this.buf.subarray(0, waiter.n);
        this.buf = this.buf.subarray(waiter.n);
        this.waiters.shift();
        waiter.resolve(out);
        continue;
      }
      if (this.error) {
        this.waiters.shift();
        waiter.reject(this.error);
        continue;
      }
      if (this.ended) {
        this.waiters.shift();
        waiter.reject(new Error("SOCKS5 connection closed early"));
        continue;
      }
      break;
    }
  }

  read(n: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, resolve, reject });
      this.flush();
    });
  }

  readAll(): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.flush();
    });
  }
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

async function socks5HttpGet(proxy: NormalizedProxy, urlString: string, timeoutMs: number): Promise<unknown> {
  const proxyUrl = new URL(proxy.server);
  const proxyHost = proxyUrl.hostname;
  const proxyPort = Number(proxyUrl.port || 1080);
  const target = new URL(urlString);
  const targetHost = target.hostname;
  const targetPort = Number(target.port || 80);
  const targetPath = `${target.pathname}${target.search}`;

  const socket = net.createConnection({ host: proxyHost, port: proxyPort });
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error("SOCKS5 geoip request timed out")));
  try {
    await once(socket, "connect");
    const reader = new SocketReader(socket);

    const hasAuth = Boolean(proxy.username || proxy.password);
    socket.write(Buffer.from(hasAuth ? [5, 2, 0, 2] : [5, 1, 0]));
    const method = await reader.read(2);
    if (method[0] !== 5) throw new Error("Invalid SOCKS5 greeting");
    if (method[1] === 2) {
      const user = Buffer.from(proxy.username ?? "", "utf8");
      const pass = Buffer.from(proxy.password ?? "", "utf8");
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
      const auth = await reader.read(2);
      if (auth[0] !== 1 || auth[1] !== 0) throw new Error("SOCKS5 authentication failed");
    } else if (method[1] !== 0) {
      throw new Error(`SOCKS5 method not accepted: ${method[1]}`);
    }

    const hostBuf = Buffer.from(targetHost, "utf8");
    const connectReq = Buffer.concat([
      Buffer.from([5, 1, 0, 3, hostBuf.length]),
      hostBuf,
      Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
    ]);
    socket.write(connectReq);
    const head = await reader.read(4);
    if (head[0] !== 5 || head[1] !== 0) throw new Error(`SOCKS5 connect failed: ${head[1]}`);
    const atyp = head[3];
    if (atyp === 1) {
      await reader.read(4 + 2);
    } else if (atyp === 4) {
      await reader.read(16 + 2);
    } else if (atyp === 3) {
      const len = await reader.read(1);
      await reader.read(len[0] + 2);
    } else {
      throw new Error(`SOCKS5 unknown address type: ${atyp}`);
    }

    const httpRequest =
      `GET ${targetPath} HTTP/1.1\r\n` +
      `Host: ${targetHost}\r\n` +
      `User-Agent: micrybrowser/${WRAPPER_VERSION}\r\n` +
      `Accept: application/json\r\n` +
      `Connection: close\r\n\r\n`;
    socket.write(httpRequest);
    const raw = await reader.readAll();
    const text = raw.toString("utf8");
    const headerEnd = text.indexOf("\r\n\r\n");
    if (headerEnd < 0) throw new Error("Invalid HTTP response through SOCKS5");
    const headers = text.slice(0, headerEnd).toLowerCase();
    const status = Number(headers.split(" ")[1] ?? 0);
    if (status !== 200) throw new Error(`HTTP ${status} through SOCKS5`);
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
  const timeout = options.timeoutMs ?? 12000;
  try {
    if (isSocksProxy(normalized) && normalized) {
      return parseGeo(await socks5HttpGet(normalized, GEO_URL, timeout));
    }
    let requestContext: APIRequestContext | null = null;
    try {
      const pwProxy = proxyToPlaywright(normalized);
      requestContext = await request.newContext({
        timeout,
        ...(pwProxy ? { proxy: pwProxy } : {}),
        ignoreHTTPSErrors: true,
      });
      const res = await requestContext.get(GEO_URL);
      if (!res.ok()) return null;
      return parseGeo(await res.json());
    } finally {
      if (requestContext) await requestContext.dispose().catch(() => {});
    }
  } catch {
    return null;
  }
}
