"""Removes a timing tell caused by Playwright's CDP ``Runtime.enable``.

With the Runtime domain enabled, V8 records a detailed stack trace (up to 200
frames) for every Error it creates, so ``new Error()`` gets slower the deeper the
call stack is. Bot detectors measure that slope (deviceandbrowserinfo.com reports
it as ``hasInconsistentTimingResolution``). ``Runtime.setMaxCallStackSizeToCapture``
with size 0 turns the capture off. V8 keeps the largest size requested by any
session, so the command has to go through Playwright's own sessions, which live in
the Playwright driver (a Node.js process). The driver is started with
``NODE_OPTIONS=--require <preload>``; the preload sends the command right after
every ``Runtime.enable`` Playwright issues.
"""

from __future__ import annotations

import contextlib
import hashlib
import os
import tempfile
import threading
from pathlib import Path
from typing import Iterator

# Playwright's CDP session class is internal; it is reached through the server
# `Browser` class exported by lib/coreBundle, whose constructor assigns `this._connection`.
DRIVER_PRELOAD = r"""'use strict';
const Module = require('module');
const originalLoad = Module._load;
function patchSessionPrototype(proto) {
  if (proto.__micrybrowserStackCapture) return;
  Object.defineProperty(proto, '__micrybrowserStackCapture', { value: true });
  const send = proto.send;
  proto.send = function (method, params) {
    const result = send.call(this, method, params);
    if (method === 'Runtime.enable') {
      send.call(this, 'Runtime.setMaxCallStackSizeToCapture', { size: 0 }).catch(() => {});
    }
    return result;
  };
}
function install(browserProto) {
  if (Object.prototype.hasOwnProperty.call(browserProto, '_connection')) return;
  Object.defineProperty(browserProto, '_connection', {
    configurable: true,
    get() { return undefined; },
    set(connection) {
      Object.defineProperty(this, '_connection', { value: connection, writable: true, configurable: true, enumerable: true });
      const session = connection && connection.rootSession;
      if (session && typeof connection.createBrowserSession === 'function') {
        patchSessionPrototype(Object.getPrototypeOf(session));
      }
    },
  });
}
Module._load = function (request) {
  const exports = originalLoad.apply(this, arguments);
  const browser = exports && exports.server && exports.server.Browser;
  if (typeof browser === 'function') {
    Module._load = originalLoad;
    install(browser.prototype);
  }
  return exports;
};
"""

_lock = threading.Lock()
_users = 0
_saved_node_options: str | None = None


def _preload_path() -> Path:
    digest = hashlib.sha256(DRIVER_PRELOAD.encode("utf-8")).hexdigest()[:16]
    path = Path(tempfile.gettempdir()) / f"micrybrowser-driver-{digest}.js"
    if not path.is_file():
        tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        tmp.write_text(DRIVER_PRELOAD, encoding="utf-8")
        os.replace(tmp, path)
    return path


@contextlib.contextmanager
def driver_preload() -> Iterator[None]:
    """Make Playwright drivers started inside this block load the preload.

    The driver copies ``os.environ`` when it starts, so NODE_OPTIONS is set for the
    duration of the block and restored once the last overlapping block exits.
    """
    global _users, _saved_node_options
    with _lock:
        if _users == 0:
            _saved_node_options = os.environ.get("NODE_OPTIONS")
            # NODE_OPTIONS treats backslashes inside quotes as escapes: use forward slashes.
            flag = f'--require "{_preload_path().as_posix()}"'
            os.environ["NODE_OPTIONS"] = f"{_saved_node_options} {flag}" if _saved_node_options else flag
        _users += 1
    try:
        yield
    finally:
        with _lock:
            _users -= 1
            if _users == 0:
                if _saved_node_options is None:
                    os.environ.pop("NODE_OPTIONS", None)
                else:
                    os.environ["NODE_OPTIONS"] = _saved_node_options
