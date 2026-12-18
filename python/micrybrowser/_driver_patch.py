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

import atexit
import contextlib
import os
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any, Iterator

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
_preload_file: Path | None = None


def _preload_path() -> Path:
    # The driver executes this file, so it lives in a private (0700) directory of
    # this process: a predictable path in a shared temp dir could be planted.
    global _preload_file
    if _preload_file is None:
        directory = tempfile.mkdtemp(prefix="micrybrowser-driver-")
        atexit.register(shutil.rmtree, directory, True)
        path = Path(directory) / "preload.js"
        path.write_text(DRIVER_PRELOAD, encoding="utf-8")
        _preload_file = path
    return _preload_file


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


_sync_local = threading.local()


def acquire_sync_playwright() -> dict[str, Any]:
    """Start (or reuse) this thread's sync Playwright; pair with ``release_sync_playwright``.

    Playwright's sync API refuses a second live instance in a thread, so every
    browser launched from one thread shares a single driver.
    """
    shared = getattr(_sync_local, "shared", None)
    if shared is None:
        from playwright.sync_api import sync_playwright

        with driver_preload():
            playwright = sync_playwright().start()
        shared = _sync_local.shared = {"playwright": playwright, "users": 0}
    shared["users"] += 1
    return shared


def release_sync_playwright(shared: dict[str, Any]) -> None:
    shared["users"] -= 1
    if shared["users"] == 0:
        if getattr(_sync_local, "shared", None) is shared:
            _sync_local.shared = None
        shared["playwright"].stop()
