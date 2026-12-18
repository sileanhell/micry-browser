import type { ProxyObject, ProxyOption } from "./types.js";

export interface NormalizedProxy {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

export function normalizeProxy(proxy?: ProxyOption): NormalizedProxy | undefined {
  if (!proxy) return undefined;
  if (typeof proxy !== "string") {
    return {
      server: proxy.server,
      bypass: proxy.bypass,
      username: proxy.username,
      password: proxy.password,
    };
  }
  // "user:pass@host:port" parses as a URL with the scheme "user:", so the scheme
  // check is explicit.
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(proxy) ? proxy : `http://${proxy}`);
  const username = url.username ? decode(url.username) : undefined;
  const password = url.password ? decode(url.password) : undefined;
  url.username = "";
  url.password = "";
  return {
    server: url.toString().replace(/\/$/, ""),
    username,
    password,
  };
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isSocksProxy(proxy?: NormalizedProxy): boolean {
  return !!proxy && /^socks(?:4|5)?:\/\//i.test(proxy.server);
}

export function proxyToPlaywright(proxy?: NormalizedProxy): ProxyObject | undefined {
  if (!proxy) return undefined;
  return {
    server: proxy.server,
    ...(proxy.bypass ? { bypass: proxy.bypass } : {}),
    ...(proxy.username ? { username: proxy.username } : {}),
    ...(proxy.password ? { password: proxy.password } : {}),
  };
}
