/**
 * Removes a timing tell caused by Playwright's CDP `Runtime.enable`.
 *
 * With the Runtime domain enabled, V8 records a detailed stack trace (up to 200
 * frames) for every Error it creates, so `new Error()` gets slower the deeper the
 * call stack is. Bot detectors measure that slope (deviceandbrowserinfo.com reports
 * it as `hasInconsistentTimingResolution`). `Runtime.setMaxCallStackSizeToCapture`
 * with size 0 turns the capture off. V8 keeps the largest size requested by any
 * session, so the command has to go through Playwright's own sessions: this patch
 * sends it right after every `Runtime.enable` Playwright issues.
 *
 * Playwright's CDP session class is internal; it is reached through the server
 * `Browser` class, whose constructor assigns `this._connection`.
 */

import { createRequire } from "node:module";

type Send = (this: unknown, method: string, params?: unknown) => Promise<unknown>;
interface SessionPrototype {
  send: Send;
}
interface CdpConnection {
  rootSession?: SessionPrototype;
  createBrowserSession?: unknown;
}

const patchedSessions = new WeakSet<object>();
let installed = false;

function patchSessionPrototype(proto: SessionPrototype): void {
  if (patchedSessions.has(proto)) return;
  patchedSessions.add(proto);
  const send = proto.send;
  proto.send = function (this: unknown, method: string, params?: unknown) {
    const result = send.call(this, method, params);
    if (method === "Runtime.enable") {
      // Same session, queued right behind Runtime.enable: applied before any page script runs.
      send.call(this, "Runtime.setMaxCallStackSizeToCapture", { size: 0 }).catch(() => {});
    }
    return result;
  };
}

export function installCdpStackCapturePatch(): void {
  if (installed) return;
  installed = true;
  let browserProto: object | undefined;
  try {
    browserProto = createRequire(import.meta.url)("playwright-core/lib/coreBundle")?.server?.Browser?.prototype;
  } catch {
    return;
  }
  if (!browserProto || Object.prototype.hasOwnProperty.call(browserProto, "_connection")) return;
  Object.defineProperty(browserProto, "_connection", {
    configurable: true,
    get(): undefined {
      return undefined;
    },
    set(this: object, connection: CdpConnection) {
      Object.defineProperty(this, "_connection", { value: connection, writable: true, configurable: true, enumerable: true });
      // Only Chromium connections expose createBrowserSession.
      const session = connection?.rootSession;
      if (session && typeof connection.createBrowserSession === "function") {
        patchSessionPrototype(Object.getPrototypeOf(session) as SessionPrototype);
      }
    },
  });
}
