"""Page init scripts applied to every SunBrowser page/context."""

from __future__ import annotations

# Hide ``webdriver`` from the ``in`` operator while returning false for the
# property value, so both fpscanner (``'webdriver' in navigator``) and
# Turnstile (``navigator.webdriver === false``) pass.
PAGE_INIT_SCRIPT = """(() => {
  try {
    const realNav = window.navigator;
    const wrapped = new WeakMap();
    const proxy = new Proxy(realNav, {
      has(target, prop) {
        if (prop === "webdriver") return false;
        return Reflect.has(target, prop);
      },
      get(target, prop) {
        if (prop === "webdriver") return false;
        const value = Reflect.get(target, prop, target);
        if (typeof value === "function") {
          let fn = wrapped.get(value);
          if (!fn) {
            fn = new Proxy(value, {
              apply(targetFn, _thisArg, args) {
                return Reflect.apply(targetFn, target, args);
              },
            });
            wrapped.set(value, fn);
          }
          return fn;
        }
        return value;
      },
    });
    Object.defineProperty(window, "navigator", {
      get() { return proxy; },
      configurable: true,
    });
  } catch {}
})();"""
