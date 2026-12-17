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
  let url: URL;
  try {
    url = new URL(proxy);
  } catch {
    // Allow host:port without scheme.
    url = new URL(`http://${proxy}`);
  }
  const username = url.username ? decodeURIComponent(url.username) : undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;
  url.username = "";
  url.password = "";
  return {
    server: url.toString().replace(/\/$/, ""),
    username,
    password,
  };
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

export function proxyToArgs(proxy?: NormalizedProxy): string[] {
  if (!proxy) return [];
  const args = [`--proxy-server=${proxy.server}`];
  if (proxy.bypass) args.push(`--proxy-bypass-list=${proxy.bypass}`);
  return args;
}
