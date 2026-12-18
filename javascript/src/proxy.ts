import { once } from "node:events";
import net from "node:net";
import tls from "node:tls";

import type { ProxyOption } from "./types.js";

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
      server: withScheme(proxy.server),
      bypass: proxy.bypass,
      username: proxy.username,
      password: proxy.password,
    };
  }
  const url = new URL(withScheme(proxy));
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

/** "host:port" means an HTTP proxy, as in Playwright and Chromium. */
function withScheme(server: string): string {
  // "user:pass@host:port" parses as a URL with the scheme "user:", so the check is explicit.
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(server) ? server : `http://${server}`;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

type Handshake = (socket: net.Socket, proxy: NormalizedProxy, host: string, port: number) => Promise<void>;

const PROXY_SCHEMES = new Map<string, { port: number; handshake: Handshake }>([
  ["http", { port: 80, handshake: httpConnect }],
  ["https", { port: 443, handshake: httpConnect }],
  ["socks", { port: 1080, handshake: socks5Connect }],
  ["socks5", { port: 1080, handshake: socks5Connect }],
  ["socks5h", { port: 1080, handshake: socks5Connect }],
  ["socks4", { port: 1080, handshake: socks4Connect }],
  ["socks4a", { port: 1080, handshake: socks4Connect }],
]);

/** Schemes Chromium's --proxy-server takes as is (it has no way to send SOCKS credentials). */
const CHROMIUM_PROXY_SCHEMES = new Set(["http", "https", "socks4", "socks5"]);

function proxyScheme(proxy: NormalizedProxy): string {
  return new URL(proxy.server).protocol.slice(0, -1).toLowerCase();
}

function schemeInfo(proxy: NormalizedProxy): { port: number; handshake: Handshake } {
  const info = PROXY_SCHEMES.get(proxyScheme(proxy));
  if (!info) throw new Error(`Unsupported proxy scheme: ${proxy.server}`);
  return info;
}

/** Proxies with credentials (or a scheme Chromium lacks, such as socks5h) go through a local relay. */
export function needsRelay(proxy: NormalizedProxy): boolean {
  return !!(proxy.username || proxy.password) || !CHROMIUM_PROXY_SCHEMES.has(proxyScheme(proxy));
}

/** Opens a TCP stream to host:port through `proxy`, or directly without one. */
export async function openTunnel(
  proxy: NormalizedProxy | undefined,
  host: string,
  port: number,
  timeoutMs = 30_000
): Promise<net.Socket> {
  const info = proxy && schemeInfo(proxy);
  let address = { host, port };
  let secure = false;
  if (proxy && info) {
    const url = new URL(proxy.server);
    address = { host: url.hostname.replace(/^\[(.*)\]$/, "$1"), port: Number(url.port) || info.port };
    secure = url.protocol === "https:";
  }
  const socket = secure
    ? tls.connect({ ...address, servername: net.isIP(address.host) ? undefined : address.host })
    : net.connect(address);
  // Failures surface through the awaited steps below and through "close".
  socket.on("error", () => {});
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error(`Connection to ${host}:${port} timed out`)));
  try {
    await once(socket, secure ? "secureConnect" : "connect");
    if (proxy && info) await info.handshake(socket, proxy, host, port);
  } catch (err) {
    socket.destroy();
    throw err;
  }
  socket.setTimeout(0);
  return socket;
}

export interface ProxyRelay {
  /** `socks5://127.0.0.1:<port>`, no credentials. */
  server: string;
  close(): Promise<void>;
}

/**
 * Starts a local unauthenticated SOCKS5 server that tunnels every connection
 * through `upstream`, so Chromium gets a plain ip:port for any proxy.
 */
export async function startProxyRelay(upstream: NormalizedProxy): Promise<ProxyRelay> {
  schemeInfo(upstream);
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const server = net.createServer((client) => {
    track(client);
    client.on("error", () => {});
    relayConnection(client, upstream, track).catch(() => client.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // The browser process keeps Node alive while it uses the relay.
  server.unref();
  const { port } = server.address() as net.AddressInfo;
  return {
    server: `socks5://127.0.0.1:${port}`,
    close: async () => {
      const closed = once(server, "close");
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

async function relayConnection(
  client: net.Socket,
  upstream: NormalizedProxy,
  track: (socket: net.Socket) => void
): Promise<void> {
  client.setTimeout(30_000, () => client.destroy());
  const [version, methodCount] = await read(client, 2);
  if (version !== 5) throw new Error("Not a SOCKS5 client");
  if (!(await read(client, methodCount)).includes(0)) {
    client.end(Buffer.from([5, 0xff]));
    return;
  }
  client.write(Buffer.from([5, 0]));
  const [, command, , addressType] = await read(client, 4);
  const host = await readSocksAddress(client, addressType);
  const port = (await read(client, 2)).readUInt16BE(0);
  if (command !== 1) {
    client.end(socks5Reply(7));
    return;
  }
  let remote: net.Socket;
  try {
    remote = await openTunnel(upstream, host, port);
  } catch {
    client.end(socks5Reply(1));
    return;
  }
  track(remote);
  if (client.destroyed) {
    remote.destroy();
    return;
  }
  client.setTimeout(0);
  client.write(socks5Reply(0));
  remote.once("close", () => client.destroy());
  client.once("close", () => remote.destroy());
  remote.pipe(client);
  client.pipe(remote);
}

function socks5Reply(code: number): Buffer {
  return Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

async function httpConnect(socket: net.Socket, proxy: NormalizedProxy, host: string, port: number): Promise<void> {
  const target = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;
  const auth =
    proxy.username || proxy.password
      ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}\r\n`
      : "";
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}\r\n`);
  let head = Buffer.alloc(0);
  let end: number;
  while ((end = head.indexOf("\r\n\r\n")) < 0) {
    if (head.length > 65536) throw new Error("Proxy CONNECT response is too large");
    head = Buffer.concat([head, await read(socket)]);
  }
  if (head.length > end + 4) socket.unshift(head.subarray(end + 4));
  const status = head.toString("latin1", 0, head.indexOf("\r\n"));
  if (!/^HTTP\/1\.[01] 200\b/.test(status)) throw new Error(`Proxy CONNECT ${target} failed: ${status}`);
}

async function socks5Connect(socket: net.Socket, proxy: NormalizedProxy, host: string, port: number): Promise<void> {
  const user = Buffer.from(proxy.username ?? "");
  const pass = Buffer.from(proxy.password ?? "");
  if (user.length > 255 || pass.length > 255) throw new Error("SOCKS5 credentials are limited to 255 bytes");
  const auth = user.length > 0 || pass.length > 0;
  socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  const [version, method] = await read(socket, 2);
  if (version !== 5) throw new Error("Invalid SOCKS5 proxy greeting");
  if (method === 2 && auth) {
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    if ((await read(socket, 2))[1] !== 0) throw new Error("SOCKS5 proxy authentication failed");
  } else if (method !== 0) {
    throw new Error(`SOCKS5 proxy accepts none of the offered auth methods (${method})`);
  }
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(host), Buffer.from([port >> 8, port & 0xff])]));
  const [, reply, , addressType] = await read(socket, 4);
  if (reply !== 0) throw new Error(`SOCKS5 proxy could not reach ${host}:${port} (code ${reply})`);
  await readSocksAddress(socket, addressType);
  await read(socket, 2);
}

async function socks4Connect(socket: net.Socket, proxy: NormalizedProxy, host: string, port: number): Promise<void> {
  if (net.isIPv6(host)) throw new Error("SOCKS4 proxies cannot reach IPv6 addresses");
  const ipv4 = net.isIPv4(host);
  // SOCKS4a: the address 0.0.0.1 makes the proxy resolve the host name that follows the user id.
  socket.write(
    Buffer.concat([
      Buffer.from([4, 1, port >> 8, port & 0xff]),
      Buffer.from(ipv4 ? host.split(".").map(Number) : [0, 0, 0, 1]),
      Buffer.from(`${proxy.username ?? ""}\0${ipv4 ? "" : `${host}\0`}`),
    ])
  );
  const [, status] = await read(socket, 8);
  if (status !== 0x5a) throw new Error(`SOCKS4 proxy could not reach ${host}:${port} (code ${status})`);
}

function socksAddress(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (net.isIPv6(host)) {
    // The URL parser canonicalizes the address to hex groups (embedded IPv4 included).
    const [head, tail] = new URL(`http://[${host}]`).hostname.slice(1, -1).split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
    const bytes = Buffer.alloc(17);
    bytes[0] = 4;
    groups.forEach((group, i) => bytes.writeUInt16BE(parseInt(group, 16), 1 + i * 2));
    return bytes;
  }
  const name = Buffer.from(host);
  if (name.length > 255) throw new Error(`Host name is too long for SOCKS5: ${host}`);
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

async function readSocksAddress(socket: net.Socket, type: number): Promise<string> {
  if (type === 1) return [...(await read(socket, 4))].join(".");
  if (type === 3) return (await read(socket, (await read(socket, 1))[0])).toString();
  if (type === 4) {
    const bytes = await read(socket, 16);
    return Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":");
  }
  throw new Error(`Unknown SOCKS address type ${type}`);
}

/** Reads exactly `n` bytes, or whatever is buffered when `n` is omitted. */
async function read(socket: net.Socket, n?: number): Promise<Buffer> {
  if (n === 0) return Buffer.alloc(0);
  for (;;) {
    const chunk = socket.read(n) as Buffer | null;
    if (chunk) {
      if (n !== undefined && chunk.length < n) break;
      return chunk;
    }
    if (socket.destroyed || socket.readableEnded) break;
    await readable(socket);
  }
  throw socket.errored ?? new Error("Proxy connection closed early");
}

function readable(socket: net.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (err?: Error): void => {
      socket.off("readable", onReadable).off("close", onClose).off("error", settle);
      if (err) reject(err);
      else resolve();
    };
    const onReadable = (): void => settle();
    const onClose = (): void => settle(new Error("Proxy connection closed early"));
    socket.on("readable", onReadable).on("close", onClose).on("error", settle);
  });
}
